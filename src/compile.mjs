// 编译器：规程 AST + 数据 + 端能力 -> 可执行产物。
// 每个目标端独立编译：独立的精度、布局、FMA、误差界、溯源与稳定性结论。
// 纪律：一个布局的界绝不覆盖另一个精度；界再小也不自动承诺名次。

import { resetProvisionRegistry, collectProvisions, ProvisionLedger } from './bounds.mjs';
import { evalReference, evalTerms, evalApprox, resolveField, collectFields } from './evaluate.mjs';
import {
  reduceSeq, reducePair, reduceFmaSeq, planSubReductions,
  judgeExactness, describeOrder,
} from './layouts.mjs';
import { addPrec, policyEqual } from './precision.mjs';
import { boundAdd, exactInput } from './bounds.mjs';
import {
  analyzeRanking, resolvePolicy, minimumRecompute, canonicalScore,
} from './rank.mjs';

export function compileProgram({ program, rows, targets, rankIndex = 0 }) {
  resetProvisionRegistry();
  const def = program.defs[0];
  if (!def) throw new Error('规程缺少归约定义');
  const rankClause = program.ranks[rankIndex];
  if (!rankClause) throw new Error('规程缺少 rank 条款');
  if (rankClause.score !== def.name) {
    throw new Error(`rank 引用的 ${rankClause.score} 与定义名 ${def.name} 不一致`);
  }

  const keys = Object.keys(rows);
  const references = new Map();
  const nanKeys = new Set();
  for (const key of keys) {
    const ref = evalReference(def.body, rows[key], key);
    references.set(key, ref);
    if (Number.isNaN(ref)) nanKeys.add(key);
  }

  const targetPlans = new Map();
  for (const [targetName, target] of Object.entries(targets)) {
    targetPlans.set(targetName, compileTarget({
      targetName, target, program, def, rankClause, rows, keys, references,
    }));
  }

  const fallbackTargets = Object.entries(targets).map(([name, t]) => ({ name, ...t }));
  const analysisTarget = selectAnalysisTarget(targets);
  const policy = resolvePolicy(rankClause, program.contracts.get(analysisTarget));

  if (policy.nan === 'reject' && nanKeys.size > 0) {
    const err = new Error(`参考分数出现 NaN（${[...nanKeys].join(', ')}），nan reject 禁止排名`);
    err.code = 'NAN_REJECT';
    err.nanKeys = [...nanKeys];
    throw err;
  }

  // 每个端独立做名次稳定性分析：用各自的近似值与各自精度/布局下的界，
  // 绝不把 f64 端的界套到 f32 端，反之亦然。
  const perTargetRanking = new Map();
  for (const [name, plan] of targetPlans) {
    const targetPolicy = resolvePolicy(rankClause, program.contracts.get(name));
    const covered = new Set(plan.results.keys());
    const items = keys.map(key => ({
      key,
      reference: canonicalScore(references.get(key), targetPolicy),
      value: plan.results.get(key)?.value ?? null,
    }));
    const bounds = new Map();
    for (const [key, res] of plan.results) bounds.set(key, res.approx.bound);
    const analysis = analyzeRanking({
      items, bounds, k: rankClause.k,
      direction: rankClause.direction, keyDirection: rankClause.keyDirection,
      policy: targetPolicy, covered,
    });
    perTargetRanking.set(name, {
      policy: targetPolicy,
      coveredKeys: [...covered],
      missingKeys: keys.filter(k => !covered.has(k)),
      ...analysis,
    });
    plan.ranking = perTargetRanking.get(name);
  }

  // 综合结论以分析基准端（优先 f64 非融合）为准，同时保留每个端各自的不稳定依据。
  const primary = perTargetRanking.get(analysisTarget);
  const missingKeys = primary.missingKeys;

  // 最小补算范围：基准端的覆盖缺口与边界项，加上其它端报告的覆盖缺口（交另一条路径）。
  const recompute = minimumRecompute({
    analysis: primary,
    missingKeys,
    fallbackTargets: fallbackTargets.filter(t => t.precision === 'f64'),
    rankClause, policy,
  });
  for (const [name, r] of perTargetRanking) {
    if (name === analysisTarget) continue;
    for (const key of r.missingKeys) {
      if (!recompute.items.some(it => it.key === key)) {
        recompute.items.push({
          key,
          reason: `端 ${name} 未覆盖该项，需交可证路径补算`,
          needs: { precision: 'f64', layout: 'seq', fused: false },
          eligibleTargets: fallbackTargets.filter(t => t.precision === 'f64').map(t => t.name),
        });
      }
    }
  }
  recompute.isComplete = recompute.items.length === 0;

  const ledger = new ProvisionLedger();
  for (const plan of targetPlans.values()) {
    for (const res of plan.results.values()) collectProvisions(ledger, res.approx);
  }

  return {
    definition: { name: def.name, rowArg: def.rowArg, ast: def.body, fields: [...collectFields(def.body)] },
    rankClause,
    policy,
    analysisTarget,
    references: Object.fromEntries(references),
    targets: Object.fromEntries(targetPlans),
    ranking: {
      rankedReference: primary.rankedReference,
      rankInfo: primary.rankInfo,
      guaranteedIn: [...primary.guaranteedIn],
      guaranteedOut: [...primary.guaranteedOut],
      frontier: primary.frontier,
      unstableOrderEvidence: primary.evidences,
      coveredKeys: primary.coveredKeys,
      missingKeys,
      // 每端各自的不稳定次序依据：误差界归属不同精度，不能合并成一条界
      perTarget: [...perTargetRanking.entries()].map(([name, r]) => ({
        target: name,
        precision: targetPlans.get(name).precision,
        layout: targetPlans.get(name).layoutPolicy,
        rankedReference: r.rankedReference,
        rankInfo: r.rankInfo,
        guaranteedIn: [...r.guaranteedIn],
        guaranteedOut: [...r.guaranteedOut],
        frontier: r.frontier,
        unstableOrderEvidence: r.evidences,
        coveredKeys: r.coveredKeys,
        missingKeys: r.missingKeys,
      })),
    },
    minimumRecompute: recompute,
    provisions: ledger.entries,
  };
}

function compileTarget({ targetName, target, program, def, rankClause, rows, keys, references }) {
  const contract = program.contracts.get(targetName);
  const precision = target.precision ?? contract?.precision;
  if (!precision) throw new Error(`端 ${targetName} 未声明精度`);
  // target.fused 是硬件能力，contract.fused 是契约许可；两者同时满足才真正融合。
  const fused = Boolean(target.fused && contract?.fused);
  const fusionDenied = Boolean(target.fused && !contract?.fused);
  const layoutPolicy = contract?.layout ?? 'seq';
  const capabilities = {
    precision,
    fused,
    ops: target.ops ?? defaultOps(target),
    maxGroup: target.maxGroup,
  };
  const policy = resolvePolicy(rankClause, contract);
  const ctx = { precision, fused, layout: layoutPolicy };

  const results = new Map();
  const perRow = [];
  for (const key of keys) {
    const row = rows[key];
    const { terms, mapOps, reduceOp, scalar, reductions } = evalTerms(def.body, row, key, ctx);
    const sourceNode = reductions[0]?.source ?? null;

    if (scalar) {
      results.set(key, {
        key, value: terms[0].v, approx: terms[0], layout: 'scalar',
        exactness: judgeExactness({
          referenceValue: references.get(key), planValue: terms[0].v,
          precision, layout: 'scalar', fused, policy, equalCheck: policyEqual,
        }),
        subReductions: [], fmaEligible: false, feasible: true,
      });
      continue;
    }

    const gating = planSubReductions({
      terms, mapOps, reduceOp, capabilities, sourceNode, rowKey: key,
    });
    if (!gating.feasible) {
      perRow.push({ key, feasible: false, reason: gating.reason, blockers: gating.blockers, subReductions: [] });
      continue;
    }

    const chosen = chooseLayout({
      layoutPolicy, fused, gating, terms, sourceNode, row, key, ctx, precision,
      reference: references.get(key), policy, reduceOp,
    });
    const assembled = assembleSubs(chosen, precision, reduceOp);
    const exactness = judgeExactness({
      referenceValue: references.get(key), planValue: assembled.value,
      precision, layout: chosen.layout, fused, policy, equalCheck: policyEqual,
    });

    results.set(key, {
      key,
      value: assembled.value,
      approx: assembled.approx,
      layout: chosen.layout,
      order: describeOrder(chosen.layout, terms.length),
      exactness,
      feasible: true,
      fmaEligible: gating.fmaEligible,
      subReductions: chosen.executed.map(s => ({
        termRange: s.termRange,
        layout: s.result.layout,
        value: s.result.value,
        bound: s.result.approx.bound,
        fused: s.result.trace.some(t => t.fused),
      })),
    });
    perRow.push({ key, feasible: true, layout: chosen.layout, exactness: exactness.basis });
  }

  return {
    name: targetName,
    precision,
    fused,
    fusionDenied,
    layoutPolicy,
    capabilities,
    results,
    rows: perRow,
    reorderContract: contract?.reorder ?? null,
  };
}

function defaultOps(target) {
  const ops = ['+', '-', '*', 'add', 'mul'];
  if (target.fused) ops.push('fma');
  return ops;
}

function chooseLayout({ layoutPolicy, fused, gating, sourceNode, row, key, ctx, precision, reference, policy, reduceOp }) {
  const run = (layout, useFma) => gating.subReductions.map(sub => {
    const effectiveLayout = useFma && gating.fmaEligible ? 'fma-seq' : layout;
    const localCtx = { ...ctx, layout: effectiveLayout, fused: useFma && gating.fmaEligible };
    if (useFma && gating.fmaEligible) {
      const pairs = buildFmaPairs(sourceNode, row, key, localCtx);
      const sliced = pairs.slice(sub.termRange[0], sub.termRange[1] + 1);
      return { termRange: sub.termRange, result: reduceFmaSeq(sliced, localCtx) };
    }
    if (layout === 'pair') {
      return { termRange: sub.termRange, result: reducePair(sub.terms, sub.reduceOp, localCtx) };
    }
    return { termRange: sub.termRange, result: reduceSeq(sub.terms, sub.reduceOp, localCtx) };
  });

  if (layoutPolicy === 'seq') {
    const useFma = fused && gating.fmaEligible;
    return { layout: useFma ? 'fma-seq' : 'seq', executed: run('seq', useFma) };
  }
  if (layoutPolicy === 'pair') {
    return { layout: 'pair', executed: run('pair', false) };
  }

  // any：重排仅在本行数据上精确可证时采用，否则保守退回 seq。
  const candidates = [
    { layout: 'seq', useFma: false, executed: run('seq', false) },
  ];
  if (gating.fmaEligible && fused) {
    candidates.push({ layout: 'fma-seq', useFma: true, executed: run('seq', true) });
  }
  candidates.push({ layout: 'pair', useFma: false, executed: run('pair', false) });

  for (const cand of candidates) {
    const assembled = assembleSubs(cand, precision, reduceOp);
    const exact = judgeExactness({
      referenceValue: reference, planValue: assembled.value,
      precision, layout: cand.layout, fused: cand.useFma, policy, equalCheck: policyEqual,
    });
    if (exact.exact) return cand;
  }
  return candidates[0];
}

function buildFmaPairs(sourceNode, row, rowKey, ctx) {
  const fields = [...collectFields(sourceNode)];
  const n = resolveField(row, fields[0], rowKey).length;
  const pairs = [];
  for (let i = 0; i < n; i++) {
    pairs.push({
      a: evalApprox(sourceNode.left, row, i, ctx, rowKey),
      b: evalApprox(sourceNode.right, row, i, ctx, rowKey),
    });
  }
  return pairs;
}

// 多片子归约拼接：片间按声明顺序做一次端精度加法并登记界；缺片由 execute 层拦截，绝不补零。
function assembleSubs(chosen, precision, reduceOp) {
  // 空归约返回该运算的中性元（加法 0、乘法 1），界为 0。
  if (chosen.executed.length === 0) {
    const neutral = reduceOp === 'mul' ? 1 : 0;
    return { value: neutral, approx: exactInput(neutral) };
  }
  if (chosen.executed.length === 1) {
    const only = chosen.executed[0].result;
    return { value: only.value, approx: only.approx };
  }
  let combinedV = chosen.executed[0].result.value;
  let combined = chosen.executed[0].result.approx;
  for (let i = 1; i < chosen.executed.length; i++) {
    const piece = chosen.executed[i].result;
    const v = addPrec(combinedV, piece.value, precision);
    combined = boundAdd(combined, piece.approx, v, {
      precision, layout: 'seq-join', note: `子归约片间顺序拼接 #${i}`,
    });
    combinedV = v;
  }
  return { value: combinedV, approx: combined };
}

function selectAnalysisTarget(targets) {
  const entries = Object.entries(targets);
  const strict = entries.find(([, t]) => t.precision === 'f64' && !t.fused);
  return strict ? strict[0] : entries[0][0];
}
