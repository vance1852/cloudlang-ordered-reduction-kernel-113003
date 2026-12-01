// 定序与名次稳定性。
// 核心纪律：误差上界小不等于名次可承诺。只有当两项真实分数之差的下界
//   gap(ref_i, ref_j) > bound_i + bound_j
// 严格成立（NaN 按策略处理），该对次序才可证稳定；否则登记为不稳定对并给出依据。

import { policyEqual, policyGap } from './precision.mjs';

// 合并 rank 条款与 contract 条款得到生效策略（rank 显式条款优先）。
export function resolvePolicy(rankClause, contract) {
  return {
    nan: rankClause.nan ?? contract?.nan ?? 'reject',
    signedZero: rankClause.signedZero ?? contract?.signedZero ?? 'equal',
  };
}

// 定序键比较：先分数方向，并列时按键方向；NaN 按策略安放。
// 返回负数表示 a 排在 b 前面。
export function makeCompare({ direction, keyDirection, policy }) {
  const scoreSign = direction === 'desc' ? -1 : 1;
  const keySign = keyDirection === 'desc' ? -1 : 1;
  return function compare(a, b) {
    const na = Number.isNaN(a.score);
    const nb = Number.isNaN(b.score);
    if (na || nb) {
      if (policy.nan === 'reject') {
        const err = new Error('遇到 NaN 分数，契约要求 reject');
        err.code = 'NAN_REJECT';
        throw err;
      }
      if (policy.nan === 'propagate') {
        const err = new Error('NaN 传播：排名不可定义');
        err.code = 'NAN_PROPAGATE';
        throw err;
      }
      // ordered：NaN 一律排到最后，多个 NaN 之间按键定序
      if (na && nb) return keySign * cmpKey(a.key, b.key);
      return na ? 1 : -1;
    }
    const sa = policy.signedZero === 'equal' && a.score === 0 ? 0 : a.score;
    const sb = policy.signedZero === 'equal' && b.score === 0 ? 0 : b.score;
    if (sa !== sb) return sa < sb ? -scoreSign : scoreSign;
    return keySign * cmpKey(a.key, b.key);
  };
}

function cmpKey(ka, kb) {
  if (ka < kb) return -1;
  if (ka > kb) return 1;
  return 0;
}

// 一对项是否可证保持参考次序。
export function isPairStable(refA, refB, boundA, boundB, policy) {
  const gap = policyGap(refA, refB, policy);
  if (!Number.isFinite(gap)) return false; // 含 NaN：不可证
  return gap > boundA + boundB;
}

// 稳定判定附带证据（每一条不稳定次序都要有依据）。
export function pairEvidence({ a, b, refA, refB, observedA, observedB, boundA, boundB, policy, direction }) {
  const gap = policyGap(refA, refB, policy);
  const tolerance = boundA + boundB;
  const stable = Number.isFinite(gap) && gap > tolerance;
  const observedGap = observedA === undefined || observedB === undefined
    ? gap
    : policyGap(observedA, observedB, policy);
  // 端的实际观察次序是否已与参考次序相反（真实翻名次，而非仅理论风险）。
  const observedFlip = Number.isFinite(gap) && Number.isFinite(observedGap)
    && Math.sign(observedA - observedB) !== 0
    && Math.sign(observedA - observedB) !== Math.sign(refA - refB);
  const base = {
    pair: [a, b],
    referenceGap: gap,
    observedGap,
    observedFlip,
    bounds: { [a]: boundA, [b]: boundB },
    combinedTolerance: tolerance,
    precisionScoped: true,
    note: '界绑定各自端精度/布局/FMA，禁止跨布局复用',
    direction,
  };
  if (stable) return { ...base, stable: true, reason: '参考差严格大于两端误差界之和，次序可证稳定' };
  if (!Number.isFinite(gap)) {
    return {
      ...base, stable: false,
      reason: policy.nan === 'reject'
        ? '参考分数含 NaN，契约要求 reject，不能产出名次'
        : '含 NaN 的对不可证次序，须按策略隔离或补算',
    };
  }
  const flipNote = observedFlip
    ? '该端实际观察值已与参考次序相反（真实翻名次）；'
    : '加法重排/融合可能翻转该对次序（当前观察未翻，但误差余量不足）；';
  return {
    ...base, stable: false,
    reason: `${flipNote}参考差 ${formatNum(gap)} 未超过组合误差界 ${formatNum(tolerance)}`,
    margin: gap - tolerance,
  };
}

// 全量稳定性分析：按端自己的近似值排名，再用参考差与端界判定每对次序可否对抗舍入扰动。
// 纪律：界小不自动承诺名次；gap 必须严格大于两端界之和，该对才算可证稳定。
export function analyzeRanking({ items, bounds, k, direction, keyDirection, policy, covered }) {
  const compare = makeCompare({ direction, keyDirection, policy });
  const ranked = items
    .filter(it => covered.has(it.key))
    .map(it => ({
      key: it.key,
      score: canonicalScore(it.value ?? it.reference, policy), // 端自身近似值决定观察名次
      reference: it.reference,
      bound: bounds.get(it.key) ?? 0,
    }))
    .sort(compare);

  const evidences = [];
  const instability = new Map(); // key -> Set(partner)
  for (let i = 0; i < ranked.length; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      const a = ranked[i];
      const b = ranked[j];
      const ev = pairEvidence({
        a: a.key, b: b.key, refA: a.reference, refB: b.reference,
        observedA: a.score, observedB: b.score,
        boundA: a.bound, boundB: b.bound, policy, direction,
      });
      if (!ev.stable) {
        evidences.push(ev);
        if (!instability.has(a.key)) instability.set(a.key, new Set());
        if (!instability.has(b.key)) instability.set(b.key, new Set());
        instability.get(a.key).add(b.key);
        instability.get(b.key).add(a.key);
      }
    }
  }

  // 最好/最坏名次：只在不可证稳定的相邻关系上允许移动。
  const rankInfo = ranked.map((it, idx) => {
    let worst = idx;
    // 向后越过所有与它不稳定的项
    let j = idx + 1;
    while (j < ranked.length && instability.get(it.key)?.has(ranked[j].key)) { worst = j; j++; }
    let best = idx;
    j = idx - 1;
    while (j >= 0 && instability.get(it.key)?.has(ranked[j].key)) { best = j; j--; }
    return {
      key: it.key,
      observedRank: idx + 1,
      bestRank: best + 1,
      worstRank: worst + 1,
      bound: it.bound,
      observedScore: it.score,
      referenceScore: it.reference,
      gapToNext: idx + 1 < ranked.length
        ? policyGap(it.score, ranked[idx + 1].score, policy)
        : null,
    };
  });

  // 保证进入 top-k：最坏名次 <= k。
  const guaranteedIn = new Set(rankInfo.filter(r => r.worstRank <= k).map(r => r.key));
  // 保证出局：最好名次 > k。
  const guaranteedOut = new Set(rankInfo.filter(r => r.bestRank > k).map(r => r.key));
  // 边界项：名次区间与第 k 名相交且未被保证。
  const frontier = rankInfo
    .filter(r => !guaranteedIn.has(r.key) && !guaranteedOut.has(r.key))
    .map(r => r.key);

  return {
    rankedReference: ranked.map(r => r.key),
    rankInfo,
    evidences,
    guaranteedIn,
    guaranteedOut,
    frontier,
  };
}

// 最小补算范围：
//  - 覆盖缺口（缺结果，绝不当零）
//  - 边界项（名次不可证）
// 并给出每条补算的原因与可替换路径（满足精度/布局要求的端）。
export function minimumRecompute({ analysis, missingKeys, fallbackTargets, rankClause, policy }) {
  const items = [];
  for (const key of missingKeys) {
    items.push({
      key,
      reason: '缺结果：分片未覆盖，按 missing incomplete 不得按零处理',
      needs: { precision: 'f64', layout: 'seq', fused: false },
      eligibleTargets: fallbackTargets.filter(t => t.precision === 'f64').map(t => t.name),
    });
  }
  for (const key of analysis.frontier) {
    items.push({
      key,
      reason: '边界项：存在不可证稳定的次序对，需要更高精度/非重排路径消解',
      needs: { precision: 'f64', layout: 'seq', fused: false },
      eligibleTargets: fallbackTargets
        .filter(t => t.precision === 'f64' || t.precision === undefined)
        .map(t => t.name),
      tiedEvidence: analysis.evidences
        .filter(e => e.pair.includes(key))
        .map(e => ({ pair: e.pair, margin: e.margin ?? null, reason: e.reason })),
    });
  }
  return {
    k: rankClause.k,
    policy,
    items,
    isComplete: items.length === 0,
    note: '补算范围是覆盖缺口与边界项的并集；已保证入/出 top-k 的项无需重算',
  };
}

// 把近似值按策略规范化（用于等值判断与报告）。
export function canonicalScore(x, policy) {
  if (Number.isNaN(x)) return NaN;
  if (x === 0 && policy.signedZero === 'equal') return 0;
  return x;
}

export function scoresEqual(a, b, policy) {
  return policyEqual(canonicalScore(a, policy), canonicalScore(b, policy), policy);
}

function formatNum(x) {
  if (typeof x !== 'number') return String(x);
  return Number.isInteger(x) ? String(x) : x.toPrecision(6);
}
