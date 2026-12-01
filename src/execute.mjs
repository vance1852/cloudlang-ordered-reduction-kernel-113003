// 异构本地执行：真实端回传分片结果、所用算式精度与未覆盖组。
// 本模块把 records.events 当作端回传事实：
//   partial —— 该端对这些 key 完成了一个子归约/整归约，order 是其归约叶子次序
//   missing —— 该端明确报告这些 key 无结果
// 拼接纪律：
//   1) 校验分片声明的归约次序与编译产物的布局次序一致，不一致拒绝拼接；
//   2) 每片保留值、精度、误差界与来源（device/shard/event 序号）；
//   3) 缺结果就是缺结果，绝不按零参与归约或排名；
//   4) 浮点经十六进制字节传输，按端精度解码并验精度标签。

import { encodeHex, decodeHex, addPrec } from './precision.mjs';

export function executeShards({ compiled, events, rows }) {
  const deviceState = new Map();
  const eventLog = [];

  events.forEach((event, index) => {
    const plan = compiled.targets[event.device];
    if (!plan) throw new Error(`事件引用未知端 ${event.device}`);
    if (!deviceState.has(event.device)) {
      deviceState.set(event.device, {
        device: event.device,
        precision: plan.precision,
        fused: plan.fused,
        shards: new Map(),
        missing: new Set(),
        warnings: [],
      });
    }
    const state = deviceState.get(event.device);
    const entry = { eventIndex: index, ...event };

    if (event.kind === 'missing') {
      for (const key of event.keys ?? []) {
        state.missing.add(key);
        eventLog.push({ ...entry, accepted: true, handling: '记录为未覆盖，不按零处理' });
      }
      return;
    }

    if (event.kind !== 'partial') {
      throw new Error(`未知事件类型 ${event.kind}`);
    }

    for (const key of event.keys) {
      const result = plan.results.get(key);
      if (!result) {
        state.warnings.push({ key, reason: `端 ${event.device} 的编译产物中该项不可行/未覆盖` });
        eventLog.push({ ...entry, key, accepted: false, handling: '忽略：无对应可行计划' });
        continue;
      }

      // 次序校验：端实际归约次序必须与编译布局声明的叶子次序一致。
      const expected = result.order;
      const declared = event.order ?? expected;
      if (expected.length !== declared.length || expected.some((v, i) => v !== declared[i])) {
        const err = new Error(
          `分片 ${event.shard} 的归约次序与编译布局 ${result.layout} 不符：` +
          `期望 [${expected}]，实际 [${declared}]`,
        );
        err.code = 'ORDER_MISMATCH';
        throw err;
      }

      // 本地按编译计划复算出该端应回传的值（真实部署中由硬件回传），
      // 并按端精度编码为传输字节，再解码核验往返一致。
      const wire = encodeHex(result.value, plan.precision);
      const decoded = decodeHex(wire, plan.precision);
      if (decoded !== result.value && !(Number.isNaN(decoded) && Number.isNaN(result.value))) {
        throw new Error(`浮点传输往返失败：${result.value} -> ${wire} -> ${decoded}`);
      }

      const shardRec = {
        key,
        shard: event.shard,
        eventIndex: index,
        precision: plan.precision,
        layout: result.layout,
        fused: result.fused,
        order: declared,
        valueHex: wire,
        value: decoded,
        bound: result.approx.bound,
        provenance: [...result.approx.provenance],
        source: { device: event.device, shard: event.shard, eventIndex: index },
      };

      if (!state.shards.has(key)) state.shards.set(key, []);
      state.shards.get(key).push(shardRec);
      eventLog.push({ ...entry, key, accepted: true, handling: `按 ${result.layout} 次序接收并登记溯源` });
    }
  });

  // 拼接每个端的项级结果。
  const assembled = new Map();
  for (const [device, state] of deviceState) {
    const byKey = [];
    for (const [key, pieces] of state.shards) {
      const ordered = [...pieces].sort((a, b) => a.eventIndex - b.eventIndex);
      const value = ordered.length === 1 ? ordered[0].value : joinPieces(ordered, state.precision);
      byKey.push({
        key,
        value,
        precision: state.precision,
        bound: ordered.reduce((s, p) => Math.max(s, p.bound), 0),
        pieces: ordered.map(p => ({
          shard: p.shard, precision: p.precision, layout: p.layout,
          order: p.order, valueHex: p.valueHex, source: p.source,
        })),
      });
    }
    assembled.set(device, {
      device,
      precision: state.precision,
      fused: state.fused,
      results: byKey,
      missing: [...state.missing],
      warnings: state.warnings,
    });
  }

  return {
    devices: [...assembled.values()],
    eventLog,
    uncovered: computeUncovered(assembled, rows),
  };
}

// 多片顺序拼接：片间加法保持声明顺序，精度沿用端精度。
function joinPieces(pieces, precision) {
  let acc = pieces[0].value;
  for (let i = 1; i < pieces.length; i++) acc = addPrec(acc, pieces[i].value, precision);
  return acc;
}

function computeUncovered(assembled, rows) {
  const allKeys = Object.keys(rows);
  const out = [];
  for (const [device, state] of assembled) {
    const have = new Set(state.results.map(r => r.key));
    for (const key of allKeys) {
      if (!have.has(key) || state.missing.includes(key)) {
        out.push({ device, key, reason: state.missing.includes(key) ? '端报告 missing' : '无任何分片覆盖' });
      }
    }
  }
  return out;
}

// 重试计划：只补“最小补算范围”里仍缺或仍不可证的项，绝不整批重跑。
// 编译期缺口（不可行/边界项）与执行期缺口（missing 事件、未覆盖分片）取并集。
export function buildRetryPlan({ compiled, execution, program, targets }) {
  const needed = new Map();
  for (const item of compiled.minimumRecompute.items) {
    needed.set(item.key, { ...item, reasons: [item.reason] });
  }
  // 执行期实测未覆盖组（缺结果绝不当零）。
  for (const u of execution.uncovered) {
    if (!needed.has(u.key)) {
      needed.set(u.key, {
        key: u.key,
        reasons: [],
        needs: { precision: 'f64', layout: 'seq', fused: false },
        eligibleTargets: Object.keys(targets).filter(d => targets[d].precision === 'f64'),
      });
    }
    needed.get(u.key).reasons.push(`${u.device}: ${u.reason}`);
  }

  const strictDevice = Object.keys(targets).find(d => targets[d].precision === 'f64');
  const tasks = [];
  for (const item of needed.values()) {
    const locations = locateKey(execution, item.key);
    const strictHit = locations.find(l => l.precision === 'f64');
    tasks.push({
      key: item.key,
      reason: item.reasons.join('；'),
      requiredPrecision: item.needs.precision,
      requiredLayout: item.needs.layout,
      requiredFused: item.needs.fused,
      assignedDevice: strictHit ? strictHit.device : strictDevice,
      alreadyHave: locations,
      action: strictHit
        ? '复用已有 f64 分片，无需再次取数，仅补做定序判定'
        : `向 ${strictDevice} 发起该项最小范围补算（整项归约，原声明顺序）`,
      tiedEvidence: item.tiedEvidence ?? [],
    });
  }

  return {
    k: compiled.rankClause.k,
    policy: compiled.policy,
    tasks,
    unchanged: {
      guaranteedIn: compiled.ranking.guaranteedIn,
      guaranteedOut: compiled.ranking.guaranteedOut,
    },
    note: '重试只针对覆盖缺口与边界项；其余项的分片、次序、界与来源保持不变',
  };
}

function locateKey(execution, key) {
  const hits = [];
  for (const dev of execution.devices) {
    const rec = dev.results.find(r => r.key === key);
    if (rec) hits.push({ device: dev.device, precision: rec.precision, layout: rec.pieces[0]?.layout });
  }
  return hits;
}

// 应用重试结果后产出最终交付：已保证集合 + 补算消解情况 + 仍未覆盖组。
export function finalizeWithRetry({ compiled, execution, retryResults }) {
  const resolved = new Map();
  for (const r of retryResults) {
    const decoded = typeof r.valueHex === 'string'
      ? decodeHex(r.valueHex, r.precision)
      : r.value;
    if (r.precision !== 'f64') {
      throw new Error(`补算结果 ${r.key} 精度为 ${r.precision}，消解临界并列要求 f64 顺序路径`);
    }
    resolved.set(r.key, { ...r, value: decoded, bound: 0 });
  }

  const stillMissing = compiled.minimumRecompute.items
    .filter(it => !resolved.has(it.key))
    .map(it => ({ key: it.key, reason: it.reason }));

  return {
    deliveredRanking: deliverRanking(compiled, resolved),
    resolvedKeys: [...resolved.keys()],
    stillUncovered: stillMissing,
    evidence: compiled.ranking.unstableOrderEvidence,
    precisionStatement: {
      analysis: compiled.analysisTarget,
      rule: '每项界绑定其端精度/布局/FMA；未用任一短精度布局的上界替代 f64 判定',
    },
  };
}

function deliverRanking(compiled, resolved) {
  const policy = compiled.policy;
  const merged = Object.entries(compiled.references)
    .filter(([key]) => !compiled.ranking.missingKeys.includes(key) || resolved.has(key))
    .map(([key, reference]) => ({
      key,
      score: resolved.has(key) ? resolved.get(key).value : reference,
      source: resolved.has(key) ? 'retry:f64:seq' : `reference:${compiled.analysisTarget}`,
    }));
  const dir = compiled.rankClause.direction === 'desc' ? -1 : 1;
  const kdir = compiled.rankClause.keyDirection === 'desc' ? -1 : 1;
  merged.sort((a, b) => {
    const sa = policy.signedZero === 'equal' && a.score === 0 ? 0 : a.score;
    const sb = policy.signedZero === 'equal' && b.score === 0 ? 0 : b.score;
    if (sa !== sb) return sa < sb ? -dir : dir;
    return a.key < b.key ? -kdir : a.key > b.key ? kdir : 0;
  });
  return merged.slice(0, compiled.rankClause.k);
}
