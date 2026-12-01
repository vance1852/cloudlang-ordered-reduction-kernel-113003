import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from './src/parser.mjs';
import { tokenize } from './src/lexer.mjs';

const FIXTURE_PROGRAM = `
score row = reduce add each product(row.value, row.weight);
contract score numeric f64;
allow reorder if rank-stable;
rank top 2 by score desc, key asc;
missing incomplete;
nan reject;
signed-zero equal;
`;

test('完整规程可解析为定义+契约+排名', () => {
  const program = parse(FIXTURE_PROGRAM);
  assert.equal(program.defs.length, 1);
  const def = program.defs[0];
  assert.equal(def.name, 'score');
  assert.equal(def.rowArg, 'row');
  assert.equal(def.body.kind, 'reduce');
  assert.equal(def.body.op, 'add');
  assert.equal(def.body.source.kind, 'bin');
  assert.equal(def.body.source.op, '*');

  const c = program.contracts.get('score');
  assert.equal(c.precision, 'f64');
  assert.equal(c.reorder, 'rank-stable');

  const r = program.ranks[0];
  assert.equal(r.k, 2);
  assert.equal(r.direction, 'desc');
  assert.equal(r.keyDirection, 'asc');
  assert.equal(r.missing, 'incomplete');
  assert.equal(r.nan, 'reject');
  assert.equal(r.signedZero, 'equal');
});

test('连字符关键字 rank-stable 与 signed-zero 被整体识别', () => {
  const tokens = tokenize('rank-stable signed-zero');
  assert.deepEqual(tokens.filter(t => t.type !== 'eof').map(t => t.value), ['rank-stable', 'signed-zero']);
});

test('FMA 与布局条款可解析，默认值正确', () => {
  const p = parse(`
    s row = reduce add each product(row.a, row.b);
    contract s numeric f32;
    allow fused;
    layout pair;
    rank top 1 by s asc, key desc;
  `);
  const c = p.contracts.get('s');
  assert.equal(c.fused, true);
  assert.equal(c.layout, 'pair');
  assert.equal(c.reorder, null);
  const r = p.ranks[0];
  assert.equal(r.missing, 'incomplete'); // 默认
});

test('fma(a,b,c) 内建与四则表达式可解析', () => {
  const p = parse(`
    s row = reduce add each fma(row.a, row.b, row.c);
    contract s numeric f64;
    rank top 3 by s desc, key asc;
  `);
  const src = p.defs[0].body.source;
  assert.equal(src.kind, 'fma');
  assert.equal(src.a.kind, 'field');
});

test('非法精度、非法布局、重复契约都报错并带位置', () => {
  assert.throws(() => parse('s row = sum(row.a); contract s numeric f16; rank top 1 by s desc, key asc;'),
    /语法错误/);
  assert.throws(() => parse(`
    s row = sum(row.a);
    contract s numeric f32; layout weird;
    rank top 1 by s desc, key asc;`), /layout/);
  assert.throws(() => parse(`
    s row = sum(row.a);
    contract s numeric f32;
    contract s numeric f64;
    rank top 1 by s desc, key asc;`), /重复声明/);
});

test('词法错误带行列号', () => {
  assert.throws(() => tokenize('a = @;'), /词法错误/);
});

test('注释与多余空白被忽略', () => {
  const p = parse(`
    # 这是注释
    s row = sum(row.a); # 行尾注释
    contract s numeric f64;
    rank top 1 by s desc, key asc;
  `);
  assert.equal(p.defs[0].name, 's');
});
