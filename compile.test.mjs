import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from './src/parser.mjs';
import { compileProgram } from './src/compile.mjs';
import { executeShards, buildRetryPlan, finalizeWithRetry } from './src/execute.mjs';

const PROGRAM = `
score row = reduce add each product(row.value, row.weight);
contract fast numeric f32;
allow reorder if rank-stable;
contract strict numeric f64;
rank top 2 by score desc, key asc;
missing incomplete;
nan reject;
signed-zero equal;
`;

function compile(rows, targets) {
  return compileProgram({ program: parse(PROGRAM), rows, targets });
}

const TARGETS = {
  fast: { precision: 'f32', fused: false },
  strict: { precision: 'f64', fused: false },
};

// 经典数据：A 在 f32 下归约成 0、f64 下为 1；B=0.75，制造 A/B 临界互换。
const ROWS = {
  A: [16777216, 1, -16777216],
  B: [0.75, 0, 0],
  C: [4, 0, 0],
  D: [-0, 0, 0],
};

test('参考分数：f64 原顺序 A=1，f32 顺序归约 A=0（精度真实改变结果）', () => {
  const out = compile(ROWS, TARGETS);
  assert.equal(out.references.A, 1);
  assert.equal(out.targets.fast.results.get('A').value, 0);
  assert.equal(out.targets.strict.results.get('A').value, 1);
  assert.equal(out.targets.fast.results.get('A').exactness.exact, false);
  assert.equal(out.targets.strict.results.get('A').exactness.basis, 'structural');
});

test('f32 端观察到 A/B 真实翻名次，并登记带精度归属的不稳定依据', () => {
  const out = compile(ROWS, TARGETS);
  const fast = out.ranking.perTarget.find(t => t.target === 'fast');
  assert.deepEqual(fast.rankedReference, ['C', 'B', 'A', 'D']); // A 翻到 B 后
  const strict = out.ranking.perTarget.find(t => t.target === 'strict');
  assert.deepEqual(strict.rankedReference, ['C', 'A', 'B', 'D']);

  const flip = fast.unstableOrderEvidence.find(e => e.pair.join() === 'B,A');
  assert.ok(flip, '必须存在 B/A 不稳定对证据');
  assert.equal(flip.observedFlip, true);
  assert.equal(flip.precisionScoped, true);
  assert.ok(flip.combinedTolerance > flip.referenceGap, '界必须大到覆盖临界差，禁止因界小而承诺名次');
});

test('误差界不跨精度复用：f32 的界显著大于 f64 的界', () => {
  const out = compile(ROWS, TARGETS);
  const fastBound = out.targets.fast.results.get('A').approx.bound;
  const strictBound = out.targets.strict.results.get('A').approx.bound;
  assert.ok(fastBound > strictBound * 1e6, `f32 界 ${fastBound} 应远大于 f64 界 ${strictBound}`);
  // 溯源条目钉死精度标签
  const provIds = out.targets.fast.results.get('A').approx.provenance;
  for (const id of provIds) {
    assert.equal(out.provisions.get(id).precision, 'f32');
  }
});

test('f64 端在该数据上可证稳定，保证集合正确', () => {
  const out = compile(ROWS, TARGETS);
  assert.deepEqual(out.ranking.guaranteedIn, ['C', 'A']);
  assert.deepEqual(out.ranking.guaranteedOut, ['B', 'D']);
  assert.deepEqual(out.ranking.frontier, []);
});

test('缺结果不当零：missing 事件只登记未覆盖，不产生零分参与排名', () => {
  const out = compile(ROWS, TARGETS);
  const events = [
    { device: 'fast', kind: 'partial', shard: 's1', keys: ['A', 'C'], order: [0, 1, 2] },
    { device: 'fast', kind: 'partial', shard: 's2', keys: ['B'], order: [0, 1, 2] },
    { device: 'fast', kind: 'missing', shard: 's2', keys: ['D'] },
    { device: 'strict', kind: 'partial', shard: 'r1', keys: ['A', 'B'], order: [0, 1, 2] },
  ];
  const exec = executeShards({ compiled: out, events, rows: ROWS });
  const fast = exec.devices.find(d => d.device === 'fast');
  assert.deepEqual(fast.missing, ['D']);
  assert.ok(!fast.results.some(r => r.key === 'D'), 'D 不得作为零分进入结果');
  const uncovered = exec.uncovered.filter(u => u.key === 'D');
  assert.ok(uncovered.some(u => u.device === 'fast'));
});

test('分片归约次序与编译布局不符时拒绝拼接', () => {
  const out = compile(ROWS, TARGETS);
  const badEvents = [
    { device: 'fast', kind: 'partial', shard: 's1', keys: ['A'], order: [2, 1, 0] },
  ];
  assert.throws(() => executeShards({ compiled: out, events: badEvents, rows: ROWS }), /归约次序/);
});

test('每片保留值、精度、误差界与来源；浮点经 hex 传输', () => {
  const out = compile(ROWS, TARGETS);
  const events = [{ device: 'strict', kind: 'partial', shard: 'r1', keys: ['A'], order: [0, 1, 2] }];
  const exec = executeShards({ compiled: out, events, rows: ROWS });
  const rec = exec.devices[0].results[0];
  assert.equal(rec.pieces[0].valueHex.length, 16); // f64 八字节
  assert.equal(rec.pieces[0].precision, 'f64');
  assert.equal(rec.pieces[0].source.shard, 'r1');
  assert.deepEqual(rec.pieces[0].order, [0, 1, 2]);
});

test('能力门控：不支持乘法的端不可行，交另一条路径', () => {
  const targets = {
    weak: { precision: 'f32', fused: false, ops: ['+', 'add'] }, // 缺 *
    strict: { precision: 'f64', fused: false },
  };
  const out = compile(ROWS, targets);
  assert.equal(out.targets.weak.results.has('A'), false);
  const plan = out.targets.weak.rows.find(r => r.key === 'A');
  assert.equal(plan.feasible, false);
  assert.match(plan.reason, /不支持/);
  // strict 端仍可证
  assert.equal(out.targets.strict.results.get('A').value, 1);
});

test('maxGroup 切分可证子归约，片间顺序拼接且界累计', () => {
  const targets = { chunked: { precision: 'f64', fused: false, maxGroup: 2 }, strict: { precision: 'f64' } };
  const out = compile(ROWS, targets);
  const res = out.targets.chunked.results.get('A');
  assert.equal(res.subReductions.length, 2); // 3 项切成 [0..1]、[2..2]
  assert.deepEqual(res.subReductions[0].termRange, [0, 1]);
  assert.deepEqual(res.subReductions[1].termRange, [2, 2]);
  assert.equal(res.value, 1); // 拼接后仍等于参考
});

test('重试计划只针对最小补算范围，不整批重跑；补算后可交付', () => {
  const out = compile(ROWS, TARGETS);
  const events = [
    { device: 'fast', kind: 'partial', shard: 's1', keys: ['A', 'C'], order: [0, 1, 2] },
    { device: 'fast', kind: 'partial', shard: 's2', keys: ['B'], order: [0, 1, 2] },
    { device: 'fast', kind: 'missing', shard: 's2', keys: ['D'] },
  ];
  const exec = executeShards({ compiled: out, events, rows: ROWS });
  const retry = buildRetryPlan({ compiled: out, execution: exec, program: parse(PROGRAM), targets: TARGETS });
  // D 是执行期覆盖缺口（missing 事件）；f64 端在本数据上稳定，故边界项为空，只补 D
  assert.deepEqual(retry.tasks.map(t => t.key), ['D']);
  assert.match(retry.tasks[0].reason, /missing|缺结果|未覆盖/);

  const final2 = finalizeWithRetry({
    compiled: out, execution: exec,
    retryResults: [{ key: 'D', precision: 'f64', value: 0 }],
  });
  assert.equal(final2.stillUncovered.length, 0);
  assert.deepEqual(final2.deliveredRanking.map(r => r.key), ['C', 'A']);
});

test('补算必须 f64 顺序路径；短精度补算被拒绝', () => {
  const out = compile(ROWS, TARGETS);
  const exec = executeShards({ compiled: out, events: [], rows: ROWS });
  assert.throws(() => finalizeWithRetry({
    compiled: out, execution: exec,
    retryResults: [{ key: 'D', precision: 'f32', value: 0 }],
  }), /消解临界并列要求 f64/);
});

test('nan reject：参考出现 NaN 时拒绝产出排名', () => {
  const nanRows = { ...ROWS, E: [NaN, 0, 0] };
  assert.throws(() => compile(nanRows, TARGETS), /NaN/);
});

test('nan ordered：NaN 排到最后而非拒绝，其余按定序键正常排名', () => {
  const prog = `
    score row = reduce add each row.value;
    contract strict numeric f64;
    rank top 3 by score desc, key asc;
    nan ordered;
    signed-zero equal;
  `;
  const out = compileProgram({
    program: parse(prog),
    rows: { A: [3], B: [NaN], C: [1], D: [2] },
    targets: { strict: { precision: 'f64' } },
  });
  assert.deepEqual(out.ranking.rankedReference, ['A', 'D', 'C', 'B']);
  assert.equal(out.policy.nan, 'ordered');
});

test('空归约返回中性元且界为零，不崩溃', () => {
  const prog = `
    score row = reduce add each row.value;
    contract strict numeric f64;
    rank top 2 by score desc, key asc;
    nan reject;
    signed-zero equal;
  `;
  const out = compileProgram({
    program: parse(prog),
    rows: { E: [], Z: [0, 0, 0] },
    targets: { strict: { precision: 'f64' } },
  });
  assert.equal(out.targets.strict.results.get('E').value, 0);
  assert.equal(out.targets.strict.results.get('E').approx.bound, 0);
});

test('signed-zero equal：-0 与 +0 同分，按定序键排序', () => {
  const rows = { Z: [-0, 0, 0], P: [0, 0, 0] };
  const out = compile(rows, TARGETS);
  const order = out.ranking.rankedReference;
  // 两者同分 0，key asc -> P 在 Z 前
  assert.deepEqual(order, ['P', 'Z']);
});

test('FMA 契约：硬件支持但契约未许可时不融合；许可后采用 fma-seq', () => {
  const fusedProgram = `
    score row = reduce add each product(row.value, row.weight);
    contract fast numeric f32;
    allow fused;
    contract strict numeric f64;
    rank top 2 by score desc, key asc;
    nan reject;
    signed-zero equal;
  `;
  // 未许可融合
  const denied = compile(ROWS, { fast: { precision: 'f32', fused: true }, strict: { precision: 'f64' } });
  assert.equal(denied.targets.fast.fused, false);
  assert.equal(denied.targets.fast.fusionDenied, true);
  assert.notEqual(denied.targets.fast.results.get('A').layout, 'fma-seq');

  // 许可融合
  const allowed = compileProgram({
    program: parse(fusedProgram), rows: ROWS,
    targets: { fast: { precision: 'f32', fused: true }, strict: { precision: 'f64' } },
  });
  assert.equal(allowed.targets.fast.fused, true);
  assert.equal(allowed.targets.fast.results.get('A').layout, 'fma-seq');
});

test('FMA 融合路径每项只记一次舍入，溯源可与 mul+add 两次舍入区分', () => {
  const prog = `
    score row = reduce add each product(row.a, row.b);
    contract fast numeric f32;
    allow fused;
    contract strict numeric f64;
    rank top 1 by score desc, key asc;
    nan reject;
    signed-zero equal;
  `;
  const rows = { X: { a: [1.1, 2.2, 3.3], b: [4.4, 5.5, 6.6] } };
  const out = compileProgram({
    program: parse(prog), rows,
    targets: { fast: { precision: 'f32', fused: true }, strict: { precision: 'f64' } },
  });
  const fmaSteps = [...out.provisions.values()].filter(p => p.kind === 'fma');
  assert.equal(fmaSteps.length, 3); // 三个乘积项，每项一次融合舍入
  assert.ok(fmaSteps.every(p => p.fused === true && p.layout === 'fma-seq'));
  // fast 端自己的溯源链上，归约累加不应再出现独立 add 舍入（已融合进 fma）
  const fastChain = new Set(out.targets.fast.results.get('X').approx.provenance);
  const fastAdds = [...fastChain].map(id => out.provisions.get(id)).filter(p => p.kind === 'add');
  assert.equal(fastAdds.length, 0);
  const fastFmas = [...fastChain].map(id => out.provisions.get(id)).filter(p => p.kind === 'fma');
  assert.equal(fastFmas.length, 3);
});

test('pair 布局改变加法次序并可产生与 seq 不同的结果，且独立给界', () => {
  const prog = `
    score row = reduce add each row.value;
    contract fast numeric f32;
    layout pair;
    contract strict numeric f64;
    rank top 1 by score desc, key asc;
    nan reject;
    signed-zero equal;
  `;
  const rows = { X: [1, 1e-7, 16777216, -16777216] };
  const out = compileProgram({
    program: parse(prog), rows,
    targets: { fast: { precision: 'f32' }, strict: { precision: 'f64' } },
  });
  const fast = out.targets.fast.results.get('X');
  assert.equal(fast.layout, 'pair');
  assert.notEqual(fast.value, out.targets.strict.results.get('X').value);
  assert.equal(fast.exactness.exact, false);
  // pair 界带 pair 布局标签，与 seq 不混用
  const tag = out.provisions.get(fast.approx.provenance.find(id => out.provisions.get(id).layout === 'pair'));
  assert.equal(tag.layout, 'pair');
});
