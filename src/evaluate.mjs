// 表达式求值：f64 参考求值（原声明顺序，作为排名事实基线）
// 与端精度项映射（每个算子按端精度舍入，输出带溯源的近似值）。
// 归约节点本身不在此处折叠，而是交给 layouts.mjs，保证加法顺序是一等契约。

import { addPrec, subPrec, mulPrec, divPrec, fmaPrec, getPrecision } from './precision.mjs';
import { approx, boundAdd, boundMul, boundFma, convertedInput, exactInput, provision } from './bounds.mjs';

// 数据行允许两种形状：
//   扁平数组 [v0, v1, ...]      -> value/weight 都解析到该数组（weight 默认全 1）
//   对象 { value: [...], weight: [...] } 或任意命名字段
export function resolveField(row, path, rowKey) {
  const parts = path.split('.');
  if (parts[0] !== 'row') throw new Error(`字段引用必须以 row. 开头：${path}`);
  const attr = parts[1];
  if (Array.isArray(row)) {
    if (attr === 'value') return row.map((v, i) => ({ v, index: i }));
    if (attr === 'weight') return row.map((v, i) => ({ v: 1, index: i }));
    throw new Error(`行 ${rowKey} 是扁平数组，不支持字段 row.${attr}`);
  }
  const vec = row[attr];
  if (vec === undefined) throw new Error(`行 ${rowKey} 缺字段 row.${attr}`);
  if (!Array.isArray(vec)) return [{ v: vec, index: 0 }];
  return vec.map((v, i) => ({ v, index: i }));
}

// 把字段引用解析为带索引的原子序列；普通表达式按当前下标逐项求值。
function fieldAt(row, path, index, rowKey) {
  const seq2 = resolveField(row, path, rowKey);
  const hit = seq2.find(s => s.index === index);
  if (!hit) throw new Error(`行 ${rowKey} 的 ${path} 在下标 ${index} 处缺值`);
  return hit.v;
}

function reductionLength(row, node, rowKey) {
  const fields = collectFields(node);
  let n = null;
  for (const f of fields) {
    const len = resolveField(row, f, rowKey).length;
    if (n === null) n = len;
    else if (n !== len) throw new Error(`行 ${rowKey} 的归约字段 ${f} 长度不一致（${n} != ${len}）`);
  }
  return n ?? 0;
}

export function collectFields(node, out = new Set()) {
  switch (node.kind) {
    case 'num': return out;
    case 'field': out.add(node.path); return out;
    case 'neg': return collectFields(node.arg, out);
    case 'bin': collectFields(node.left, out); return collectFields(node.right, out);
    case 'fma': collectFields(node.a, out); collectFields(node.b, out); return collectFields(node.c, out);
    case 'reduce': return collectFields(node.source, out);
    default: throw new Error(`未知表达式节点 ${node.kind}`);
  }
}

// ---------- f64 参考求值（宿主 f64，原声明顺序） ----------

function evalF64Full(node, row, index, rowKey) {
  switch (node.kind) {
    case 'num': return node.value;
    case 'field': return fieldAt(row, node.path, index, rowKey);
    case 'neg': return -evalF64Full(node.arg, row, index, rowKey);
    case 'bin': {
      const a = evalF64Full(node.left, row, index, rowKey);
      const b = evalF64Full(node.right, row, index, rowKey);
      return node.op === '+' ? a + b : node.op === '-' ? a - b : node.op === '*' ? a * b : a / b;
    }
    case 'fma': {
      const a = evalF64Full(node.a, row, index, rowKey);
      const b = evalF64Full(node.b, row, index, rowKey);
      const c = evalF64Full(node.c, row, index, rowKey);
      return a * b + c; // 参考侧按两次舍入的普通算术
    }
    case 'reduce': {
      const n = reductionLength(row, node.source, rowKey);
      let acc = node.op === 'mul' ? 1 : 0;
      for (let i = 0; i < n; i++) {
        const v = evalF64Full(node.source, row, i, rowKey);
        acc = node.op === 'add' ? acc + v : acc * v;
      }
      return acc;
    }
    default:
      throw new Error(`未知表达式节点 ${node.kind}`);
  }
}

export function evalReference(body, row, rowKey) {
  return evalF64Full(body, row, 0, rowKey);
}

// ---------- 端精度项映射 ----------

function arith(op, a, b, precName) {
  return op === '+' ? addPrec(a, b, precName)
    : op === '-' ? subPrec(a, b, precName)
      : op === '*' ? mulPrec(a, b, precName)
        : divPrec(a, b, precName);
}

function boundArith(op, a, b, v, ctx) {
  if (op === '+' || op === '-') {
    return boundAdd(a, b, v, { precision: ctx.precision, layout: ctx.layout, note: '项内加/减' });
  }
  if (op === '*') return boundMul(a, b, v, { precision: ctx.precision, layout: ctx.layout });
  // 除法按乘性一阶保守界处理（归约语言主用乘加，除法不是主路径），并登记同源 u 的溯源。
  const u = getPrecision(ctx.precision).u;
  const denom = Math.max(Math.abs(b.v) - b.bound, Number.MIN_VALUE);
  const local = (Math.abs(a.v) / denom) * (u / (1 - u));
  const prov = provision({
    kind: 'div', precision: ctx.precision, layout: ctx.layout, u, op: 'div',
    operands: [a.v, b.v], local, cumulative: a.bound + b.bound + local,
  });
  return approx(v, a.bound + b.bound + local, [...a.provenance, ...b.provenance, prov.id]);
}

export function evalApprox(node, row, index, ctx, rowKey) {
  switch (node.kind) {
    case 'num':
      return ctx.precision === 'f64'
        ? exactInput(node.value)
        : convertedInput(node.value, ctx.precision, ctx.layout);
    case 'field': {
      const v = fieldAt(row, node.path, index, rowKey);
      return ctx.precision === 'f64' ? exactInput(v) : convertedInput(v, ctx.precision, ctx.layout);
    }
    case 'neg': {
      const inner = evalApprox(node.arg, row, index, ctx, rowKey);
      return approx(-inner.v, inner.bound, inner.provenance);
    }
    case 'bin': {
      const a = evalApprox(node.left, row, index, ctx, rowKey);
      const b = evalApprox(node.right, row, index, ctx, rowKey);
      const v = arith(node.op, a.v, b.v, ctx.precision);
      return boundArith(node.op, a, b, v, ctx);
    }
    case 'fma': {
      const a = evalApprox(node.a, row, index, ctx, rowKey);
      const b = evalApprox(node.b, row, index, ctx, rowKey);
      const c = evalApprox(node.c, row, index, ctx, rowKey);
      if (!ctx.fused) {
        // 端不支持 FMA 时拆成 mul+add，两次舍入
        const p = mulPrec(a.v, b.v, ctx.precision);
        const pb = boundMul(a, b, p, { precision: ctx.precision, layout: ctx.layout });
        const s = addPrec(pb.v, c.v, ctx.precision);
        return boundAdd(pb, c, s, { precision: ctx.precision, layout: ctx.layout, note: 'FMA 被拆为 mul+add' });
      }
      const v = fmaPrec(a.v, b.v, c.v, ctx.precision);
      return boundFma(a, b, c, v, { precision: ctx.precision, layout: ctx.layout });
    }
    default:
      throw new Error(`项映射阶段不应出现节点 ${node.kind}`);
  }
}

// 求一个归约表达式的项序列（端精度近似值），并报告映射阶段用到的算子集合。
export function evalTerms(body, row, rowKey, ctx) {
  const reduceNodes = [];
  walkReduce(body, reduceNodes);
  if (reduceNodes.length === 0) {
    // 无归约的纯标量表达式
    const ap = evalApprox(body, row, 0, ctx, rowKey);
    return { terms: [ap], reductions: [], mapOps: opsOf(body), scalar: true };
  }
  if (reduceNodes.length > 1) {
    throw new Error('当前每个定义只支持一个归约节点；嵌套/多归约请拆成多个定义');
  }
  const red = reduceNodes[0];
  const n = reductionLength(row, red.source, rowKey);
  const terms = [];
  for (let i = 0; i < n; i++) terms.push(evalApprox(red.source, row, i, ctx, rowKey));
  return { terms, reductions: [red], mapOps: opsOf(red.source), scalar: false, reduceOp: red.op };
}

function walkReduce(node, out) {
  if (node.kind === 'reduce') { out.push(node); return; }
  for (const key of ['left', 'right', 'arg', 'a', 'b', 'c', 'source']) {
    if (node[key]) walkReduce(node[key], out);
  }
}

function opsOf(node, set = new Set()) {
  if (node.kind === 'bin') { set.add(node.op === '/' ? 'div' : node.op); opsOf(node.left, set); opsOf(node.right, set); }
  if (node.kind === 'fma') { set.add('fma'); opsOf(node.a, set); opsOf(node.b, set); opsOf(node.c, set); }
  if (node.kind === 'neg') opsOf(node.arg, set);
  if (node.kind === 'reduce') opsOf(node.source, set);
  return set;
}
