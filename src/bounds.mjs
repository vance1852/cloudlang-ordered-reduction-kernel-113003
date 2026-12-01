// 前向误差界，带逐步溯源。
// 每条界都绑定 (精度, 布局, FMA, 端, 项键)，禁止把一个布局/精度的上界套到另一个上。
// 界的解析模型（u 为该精度单位舍入）：
//   fl(a+b) = (a+b)(1+d), |d| <= u；界按 |a|+|b| 递推，gamma_1 = u/(1-u)
//   fl(a*b) = ab(1+d), |d| <= u
//   fma(a,b,c) = (ab+c)(1+d), |d| <= u —— 仅一次舍入，不重复记两次
// 输入折算误差按实际残差记入（|x - tilde x|，f64 中精确求得）。

import { getPrecision, roundToPrecision } from './precision.mjs';

let seq = 0;

// 全局溯源登记册：provision 条目只存一份，近似值与编译产物按 id 引用。
export const PROVISION_REGISTRY = new Map();

export function resetProvisionRegistry() {
  PROVISION_REGISTRY.clear();
  seq = 0;
}

// 溯源片段：说明界的每一段从何而来，并钉死其精度/布局/FMA 归属。
export function provision({
  kind, precision, layout = null, fused = false,
  u = null, op = null, operands = [],
  local = 0, cumulative = 0, note = null,
}) {
  const rec = {
    id: `p${++seq}`,
    kind,
    precision,
    layout,
    fused,
    u: u ?? (precision ? getPrecision(precision).u : null),
    op,
    operands,
    local,
    cumulative,
    note,
  };
  PROVISION_REGISTRY.set(rec.id, rec);
  return rec;
}

// 近似值：值 + 严格非负的绝对误差上界 + 溯源 id 链（去重保序）。
export function approx(v, bound = 0, provenance = []) {
  const b = Math.max(0, bound); // 钳制浮点相消产生的微小负值，界必须非负
  return { v, bound: b, provenance: [...new Set(provenance)] };
}

export function exactInput(v) {
  return approx(v, 0, []);
}

// 输入折算到端精度：舍入值 + 实际残差界。
export function convertedInput(x, precName, layout) {
  const v = roundToPrecision(x, getPrecision(precName));
  const residual = Math.abs(v - x);
  const prov = provision({
    kind: 'input-conversion', precision: precName, layout,
    local: residual, cumulative: residual, operands: [x],
    note: 'f64 输入折算为端精度的实际残差',
  });
  return approx(v, residual, [prov.id]);
}

function chain(a, b, prov) {
  return [...new Set([...a.provenance, ...(b ? b.provenance : []), prov.id])];
}

function chain3(a, b, c, prov) {
  return [...new Set([...a.provenance, ...b.provenance, ...c.provenance, prov.id])];
}

// 舍入加：先验界用 |a|+|b|，使界不依赖具体重排后的中间值。
export function boundAdd(a, b, v, { precision, layout, fused = false, note = null }) {
  const u = getPrecision(precision).u;
  const local = (Math.abs(a.v) + Math.abs(b.v) + a.bound + b.bound) * (u / (1 - u));
  const prev = a.bound + b.bound;
  const prov = provision({
    kind: 'add', precision, layout, fused, u, op: 'add',
    operands: [a.v, b.v], local, cumulative: prev + local, note,
  });
  return approx(v, prev + local, chain(a, b, prov));
}

// 舍入乘。
export function boundMul(a, b, v, { precision, layout, note = null }) {
  const u = getPrecision(precision).u;
  const prev = Math.abs(a.v) * b.bound + Math.abs(b.v) * a.bound + a.bound * b.bound;
  const local = (Math.abs(a.v) * Math.abs(b.v) + prev) * (u / (1 - u));
  const prov = provision({
    kind: 'mul', precision, layout, fused: false, u, op: 'mul',
    operands: [a.v, b.v], local, cumulative: prev + local, note,
  });
  return approx(v, prev + local, chain(a, b, prov));
}

// 融合乘加：只有一次舍入，误差记一次 u；不得按 mul+add 记两次。
export function boundFma(a, b, c, v, { precision, layout, note = null }) {
  const u = getPrecision(precision).u;
  const prop = Math.abs(a.v) * b.bound + Math.abs(b.v) * a.bound + a.bound * b.bound + c.bound;
  const inner = Math.abs(a.v) * Math.abs(b.v) + Math.abs(c.v);
  const local = (inner + prop) * (u / (1 - u));
  const prov = provision({
    kind: 'fma', precision, layout, fused: true, u, op: 'fma',
    operands: [a.v, b.v, c.v], local, cumulative: prop + local, note,
  });
  return approx(v, prop + local, chain3(a, b, c, prov));
}

// 从若干近似值回收溯源条目到编译产物登记表。
export function collectProvisions(ledger, ...approxs) {
  for (const ap of approxs) {
    if (!ap) continue;
    for (const id of ap.provenance) {
      const rec = PROVISION_REGISTRY.get(id);
      if (rec && !ledger.entries.has(id)) ledger.entries.set(id, rec);
    }
  }
  return ledger;
}

export class ProvisionLedger {
  constructor() { this.entries = new Map(); }
}
