// 归约布局：把端精度项序列按受契约约束的加法树折叠，并逐步登记误差界。
//   seq     —— 原声明顺序左结合：acc = ((t0 + t1) + t2) + ...
//   pair    —— 平衡成对归约：(t0+t1) + (t2+t3) + ...，加法树重排
//   fma-seq —— 乘积项与累加融合：acc = fma(product 操作数..., acc)，一次舍入
// 每个布局独立求值、独立给界；不同布局的界与溯源不互通。

import { addPrec, mulPrec, fmaPrec } from './precision.mjs';
import { approx, boundAdd, boundFma, boundMul, exactInput } from './bounds.mjs';

const NEUTRAL = { add: 0, mul: 1 };

// 顺序布局。
export function reduceSeq(terms, op, ctx) {
  const layout = 'seq';
  const trace = [];
  let acc = exactInput(NEUTRAL[op]);
  let accV = NEUTRAL[op];
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i];
    if (op === 'add') {
      const v = addPrec(accV, t.v, ctx.precision);
      acc = boundAdd(acc, t, v, { precision: ctx.precision, layout, fused: false, note: `顺序加第 ${i} 项` });
      accV = v;
    } else {
      const v = mulPrec(accV, t.v, ctx.precision);
      acc = reduceMulStep(acc, t, v, ctx, layout, i);
      accV = v;
    }
    trace.push({ layout, index: i, v: accV, bound: acc.bound });
  }
  return { value: accV, approx: acc, trace, layout, order: terms.map((_, i) => i) };
}

// 成对（平衡）布局：递归两两合并，保留叶子次序与合并树。
export function reducePair(terms, op, ctx) {
  const layout = 'pair';
  const trace = [];
  if (terms.length === 0) {
    const z = exactInput(NEUTRAL[op]);
    return { value: NEUTRAL[op], approx: z, trace, layout, order: [] };
  }
  const nodes = terms.map((t, i) => ({ approx: t, v: t.v, leaves: [i] }));
  let level = 0;
  let working = nodes;
  while (working.length > 1) {
    const next = [];
    for (let i = 0; i < working.length; i += 2) {
      if (i + 1 === working.length) { next.push(working[i]); continue; }
      const a = working[i];
      const b = working[i + 1];
      let merged;
      if (op === 'add') {
        const v = addPrec(a.v, b.v, ctx.precision);
        const ap = boundAdd(a.approx, b.approx, v, {
          precision: ctx.precision, layout, fused: false, note: `成对归约 L${level}`,
        });
        merged = { approx: ap, v, leaves: [...a.leaves, ...b.leaves] };
      } else {
        const v = mulPrec(a.v, b.v, ctx.precision);
        const ap = reduceMulStep(a.approx, b.approx, v, ctx, layout, level);
        merged = { approx: ap, v, leaves: [...a.leaves, ...b.leaves] };
      }
      trace.push({ layout, level, leaves: merged.leaves, v: merged.v, bound: merged.approx.bound });
      next.push(merged);
    }
    working = next;
    level++;
  }
  return {
    value: working[0].v, approx: working[0].approx, trace, layout,
    order: working[0].leaves,
  };
}

// FMA 顺序布局：仅适用于“乘积之和”。若项的溯源不是单次 mul，则拒绝融合
// （无法保证一次舍入语义），由上层回退到 mul+add。
export function reduceFmaSeq(termPairs, ctx) {
  const layout = 'fma-seq';
  const trace = [];
  let accV = 0;
  let acc = exactInput(0);
  termPairs.forEach(({ a, b }, i) => {
    const v = fmaPrec(a.v, b.v, accV, ctx.precision);
    acc = boundFma(a, b, acc, v, {
      precision: ctx.precision, layout, note: `FMA 累加第 ${i} 项（一次舍入）`,
    });
    accV = v;
    trace.push({ layout, index: i, v: accV, bound: acc.bound, fused: true });
  });
  return { value: accV, approx: acc, trace, layout, order: termPairs.map((_, i) => i) };
}

// 乘法归约步：界的增长按乘性一阶项。
function reduceMulStep(acc, t, v, ctx, layout, i) {
  return boundMul(acc, t, v, { precision: ctx.precision, layout, note: `乘法归约第 ${i} 步` });
}

// 能力门控 + 子归约切分。
// capabilities: { precision, fused, ops:Set|Array, maxGroup? }
// 返回 { feasible, reason, subReductions }
export function planSubReductions({ terms, mapOps, reduceOp, capabilities, sourceNode, rowKey }) {
  const ops = new Set(capabilities.ops ?? []);
  const blockers = [];
  for (const op of mapOps) {
    if (!ops.has(op)) blockers.push({ op, stage: 'map', reason: `端不支持项内运算 ${op}` });
  }
  if (!ops.has(reduceOp)) blockers.push({ op: reduceOp, stage: 'reduce', reason: `端不支持归约运算 ${reduceOp}` });

  const maxGroup = capabilities.maxGroup ?? terms.length;
  const subReductions = [];
  for (let start = 0; start < terms.length; start += maxGroup) {
    const slice = terms.slice(start, start + maxGroup);
    subReductions.push({
      rowKey,
      termRange: [start, start + slice.length - 1],
      terms: slice,
      reduceOp,
    });
  }

  // FMA 可行性：契约允许融合、端支持 fma、且源是纯乘积。
  const fmaEligible = Boolean(
    capabilities.fused && sourceNode && sourceNode.kind === 'bin' && sourceNode.op === '*',
  );

  if (blockers.length > 0) {
    return {
      feasible: false,
      reason: blockers.map(b => b.reason).join('；'),
      blockers,
      subReductions: [],
      fmaEligible: false,
    };
  }
  return { feasible: true, reason: null, blockers: [], subReductions, fmaEligible };
}

// 按契约选择布局并执行一个已切分的子归约。
export function executeSubReduction(sub, { layout, fused, precision, fmaPairs = null }) {
  const ctx = { precision, layout, fused };
  const op = sub.reduceOp;
  if (fused && layout === 'fma-seq' && fmaPairs) {
    const slicePairs = fmaPairs.slice(sub.termRange[0], sub.termRange[1] + 1);
    return reduceFmaSeq(slicePairs, ctx);
  }
  if (layout === 'pair') return reducePair(sub.terms, op, ctx);
  return reduceSeq(sub.terms, op, ctx);
}

// 精确性判定：
// 1) 结构性精确：f64、无重排（seq）、未融合 —— 与参考求值同一条算术路径；
// 2) 数据相关精确：结构不同但在本行实际数据上逐位相等（含策略化负零/NaN 处理）。
// 两种情形都给证据；数据相关精确只对当前输入成立，不得外推。
export function judgeExactness({ referenceValue, planValue, precision, layout, fused, policy, equalCheck }) {
  if (precision === 'f64' && layout === 'seq' && !fused) {
    return { exact: true, basis: 'structural', note: 'f64 原顺序非融合路径与参考求值同构' };
  }
  const same = equalCheck(referenceValue, planValue, policy);
  if (same) {
    return {
      exact: true, basis: 'data-dependent',
      note: `在当前输入数据上逐位/策略相等；换数据后需重新判定（布局=${layout}, 精度=${precision}, fused=${fused}）`,
    };
  }
  return {
    exact: false, basis: 'none',
    note: `布局 ${layout}@${precision}${fused ? '(fused)' : ''} 与参考值存在可观测差异`,
  };
}

// 供报告使用：列出一个布局的全部加法次序（叶子下标序列）。
export function describeOrder(layoutName, n) {
  if (layoutName === 'seq' || layoutName === 'fma-seq') return Array.from({ length: n }, (_, i) => i);
  const leaves = Array.from({ length: n }, (_, i) => i);
  const working = leaves.map(x => [x]);
  while (working.length > 1) {
    const next = [];
    for (let i = 0; i < working.length; i += 2) {
      next.push(i + 1 < working.length ? [...working[i], ...working[i + 1]] : working[i]);
    }
    working.length = 0;
    working.push(...next);
  }
  return working[0] ?? [];
}
