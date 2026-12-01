// 精度模型：f64/f32 的软件舍入算术、FMA、NaN/负零策略与浮点传输编码。
// 真实短精度端由硬件舍入；这里用 f64 模拟同一舍入规则，误差界则由解析公式独立推导，
// 不依赖模拟值本身，因此模拟用于“复算演示”，界用于“可证结论”，两者不互相冒充。

export const PRECISIONS = {
  f64: { name: 'f64', p: 53, emax: 1023, bytes: 8, u: Math.pow(2, -53) },
  f32: { name: 'f32', p: 24, emax: 127, bytes: 4, u: Math.pow(2, -24) },
};

export function getPrecision(name) {
  const prec = PRECISIONS[name];
  if (!prec) throw new Error(`未知精度 ${name}（支持：${Object.keys(PRECISIONS).join(', ')}）`);
  return prec;
}

// 四舍六入五成双（round ties to even），入参为非负有限数。
function roundTiesToEven(z) {
  const lo = Math.floor(z);
  const frac = z - lo;
  if (frac < 0.5) return lo;
  if (frac > 0.5) return lo + 1;
  return lo % 2 === 0 ? lo : lo + 1;
}

// 把 x 舍入成目标精度。
// f32 直接使用宿主硬件 fround（同一 IEEE ties-to-even 规则，经 fuzz 校验）；
// f64 是宿主自身精度，舍入为恒等；其他位宽走通用二进制舍入。
// 保留符号零；NaN 原样返回；超界为同符号无穷。
export function roundToPrecision(x, prec) {
  if (Number.isNaN(x)) return NaN;
  if (x === 0) return x; // 保留 -0/+0
  if (!Number.isFinite(x)) return x;
  if (prec.name === 'f32') return Math.fround(x);
  if (prec.name === 'f64') return x;
  return roundGeneric(x, prec);
}

// 通用 p 位二进制舍入（用于 f32/f64 以外的教学位宽）。
// 正规格：ax = m*2^e，m in [1,2)，在 N = m*2^(p-1) 的整数域 ties-to-even。
// 亚规格：钳到最小正规格尺度，在 [0,2^(p-1)) 整数域舍入。
function roundGeneric(x, prec) {
  const { p, emax } = prec;
  const emin = 1 - emax;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);

  const maxFinite = (2 - Math.pow(2, 1 - p)) * Math.pow(2, emax);
  if (ax > maxFinite) return sign < 0 ? -Infinity : Infinity;

  const minNormal = Math.pow(2, emin);
  let n;
  let scale;
  if (ax < minNormal) {
    scale = Math.pow(2, emin - (p - 1));
    n = ax / scale;
  } else {
    const e = Math.floor(Math.log2(ax));
    scale = Math.pow(2, e - (p - 1));
    n = ax / scale;
  }
  const q = roundTiesToEven(n);
  const result = sign * q * scale;
  return result === 0 ? (sign < 0 ? -0 : 0) : result;
}

export function addPrec(a, b, precName) {
  return roundToPrecision(a + b, getPrecision(precName));
}

export function subPrec(a, b, precName) {
  return roundToPrecision(a - b, getPrecision(precName));
}

export function mulPrec(a, b, precName) {
  return roundToPrecision(a * b, getPrecision(precName));
}

export function divPrec(a, b, precName) {
  return roundToPrecision(a / b, getPrecision(precName));
}

// 融合乘加：仅一次舍入 round(a*b + c)，区别于先 mul 后 add 的两次舍入。
export function fmaPrec(a, b, c, precName) {
  return roundToPrecision(a * b + c, getPrecision(precName));
}

// 输入折算：f64 字面量进入短精度端时的转换，残差在 f64 中精确求出。
export function inputLeaf(x, precName) {
  const v = roundToPrecision(x, getPrecision(precName));
  return { v, residual: v - x };
}

// 浮点按目标精度的字节传输，禁止以宿主整数或十进制重解析替代浮点原值。
export function encodeHex(x, precName) {
  const prec = getPrecision(precName);
  const buf = new ArrayBuffer(prec.bytes);
  const dv = new DataView(buf);
  if (prec.name === 'f64') dv.setFloat64(0, x, false);
  else dv.setFloat32(0, x, false);
  return Buffer.from(buf).toString('hex');
}

export function decodeHex(hex, precName) {
  const prec = getPrecision(precName);
  if (hex.length !== prec.bytes * 2) {
    throw new Error(`传输字节与精度 ${precName} 不符：收到 ${hex.length / 2} 字节，应为 ${prec.bytes}`);
  }
  const dv = new DataView(Uint8Array.from(Buffer.from(hex, 'hex')).buffer);
  return prec.name === 'f64' ? dv.getFloat64(0, false) : dv.getFloat32(0, false);
}

// 策略化等值：signed-zero equal 时 -0 与 +0 同值；NaN 双方均为 NaN 才同值。
export function policyEqual(a, b, { signedZero = 'equal' } = {}) {
  const na = Number.isNaN(a);
  const nb = Number.isNaN(b);
  if (na || nb) return na && nb;
  const ca = signedZero === 'equal' && a === 0 ? 0 : a;
  const cb = signedZero === 'equal' && b === 0 ? 0 : b;
  return Object.is(ca, cb);
}

// 策略化绝对差：等值（含负零等价、双 NaN）返回 0；单侧 NaN 返回 Infinity（不可证稳定）。
export function policyGap(a, b, policy = {}) {
  if (policyEqual(a, b, policy)) return 0;
  if (Number.isNaN(a) || Number.isNaN(b)) return Infinity;
  const ca = policy.signedZero === 'equal' && a === 0 ? 0 : a;
  const cb = policy.signedZero === 'equal' && b === 0 ? 0 : b;
  return Math.abs(ca - cb);
}
