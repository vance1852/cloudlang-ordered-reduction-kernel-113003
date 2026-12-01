#!/usr/bin/env node
// 可执行产物报告：读取资料目录 -> 解析规程 -> 异构编译 -> 分片执行 -> 重试计划。
// 用法：node cli.mjs [资料目录，默认 fixtures]

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from './src/parser.mjs';
import { compileProgram } from './src/compile.mjs';
import { executeShards, buildRetryPlan, finalizeWithRetry } from './src/execute.mjs';
import { readInput } from './input.mjs';

export async function buildReport(folder = 'fixtures') {
  const input = await readInput(folder);
  const records = JSON.parse(await readFile(join(folder, 'records.json'), 'utf8'));
  const program = parse(input.source);
  let compiled;
  try {
    compiled = compileProgram({
      program,
      rows: records.rows,
      targets: records.targets,
    });
  } catch (err) {
    if (err.code === 'NAN_REJECT') return { ok: false, stage: 'compile', error: err.message, nanKeys: err.nanKeys };
    throw err;
  }
  const execution = executeShards({ compiled, events: records.events, rows: records.rows });
  const retry = buildRetryPlan({
    compiled, execution, program, targets: records.targets,
  });
  return { ok: true, program, compiled, execution, retry };
}

export function renderReport(report) {
  if (!report.ok) return `[中止] ${report.error}`;
  const { compiled, execution, retry } = report;
  const lines = [];
  const p = (s = '') => lines.push(s);

  p('== 规程与契约 ==');
  p(`定义: ${compiled.definition.name}（字段 ${compiled.definition.fields.join(', ')}）`);
  p(`排名: top ${compiled.rankClause.k}，分数 ${compiled.rankClause.direction}，定序键 ${compiled.rankClause.keyDirection}`);
  p(`策略: nan=${compiled.policy.nan}，signed-zero=${compiled.policy.signedZero}，missing=${compiled.rankClause.missing}`);
  p(`分析基准端: ${compiled.analysisTarget}`);
  p();

  p('== 参考分数（f64 原声明顺序） ==');
  for (const [key, v] of Object.entries(compiled.references)) p(`  ${key}: ${fmt(v)}`);
  p();

  for (const [name, plan] of Object.entries(compiled.targets)) {
    p(`== 端 ${name}（${plan.precision}${plan.fused ? '/FMA' : ''}，布局策略 ${plan.layoutPolicy}，契约 reorder=${plan.reorderContract ?? '未声明'}）==`);
    for (const [key, res] of plan.results) {
      p(`  ${key}: 值=${fmt(res.value)} 布局=${res.layout} 次序=[${res.order}] 误差界=${res.approx.bound.toExponential(3)} 精确性=${res.exactness.basis}`);
      for (const sub of res.subReductions) {
        p(`      子归约 [${sub.termRange.join('..')}] ${sub.layout}${sub.fused ? '(fused)' : ''} 值=${fmt(sub.value)} 界=${sub.bound.toExponential(3)}`);
      }
    }
    const infeasible = plan.rows.filter(r => !r.feasible);
    for (const r of infeasible) p(`  ${r.key}: 不可行 —— ${r.reason}`);
    p();
  }

  p('== 名次稳定性（基准端 ' + compiled.analysisTarget + '；界小不自动承诺名次） ==');
  for (const info of compiled.ranking.rankInfo) {
    p(`  ${info.key}: 观察名次 ${info.observedRank}，可证名次区间 [${info.bestRank}..${info.worstRank}]，界=${info.bound.toExponential(3)}`);
  }
  p(`  保证进入 top-${compiled.rankClause.k}: ${compiled.ranking.guaranteedIn.join(', ') || '（无）'}`);
  p(`  保证出局: ${compiled.ranking.guaranteedOut.join(', ') || '（无）'}`);
  p(`  边界项: ${compiled.ranking.frontier.join(', ') || '（无）'}`);
  p();

  p('== 各端独立排名结论（误差界归属各自精度，禁止跨端复用） ==');
  for (const r of compiled.ranking.perTarget) {
    p(`  端 ${r.target}（${r.precision}/${r.layout}）观察排名: ${r.rankedReference.join(' > ')}`);
    p(`    保证入 top-${compiled.rankClause.k}: ${r.guaranteedIn.join(', ') || '（无）'}；边界项: ${r.frontier.join(', ') || '（无）'}；缺: ${r.missingKeys.join(', ') || '（无）'}`);
    for (const ev of r.unstableOrderEvidence) {
      p(`    不稳定 [${ev.pair.join(' vs ')}]${ev.observedFlip ? '（已真实翻名次）' : ''}: ${ev.reason}`);
    }
  }
  p();

  p('== 分片执行与未覆盖组 ==');
  for (const dev of execution.devices) {
    p(`  端 ${dev.device}（${dev.precision}）:`);
    for (const r of dev.results) {
      p(`    ${r.key}: ${r.pieces.map(x => `${x.shard}:${x.valueHex}`).join(' + ')} = ${fmt(r.value)}（界 ${r.bound.toExponential(3)}）`);
    }
    if (dev.missing.length) p(`    缺项（不当零）: ${dev.missing.join(', ')}`);
  }
  for (const u of execution.uncovered) p(`  未覆盖: ${u.device}/${u.key} —— ${u.reason}`);
  p();

  p('== 最小补算范围与重试计划 ==');
  for (const task of retry.tasks) {
    p(`  ${task.key}: ${task.reason}`);
    p(`      需要 ${task.requiredPrecision}/${task.requiredLayout} fused=${task.requiredFused}；分派 ${task.assignedDevice}；${task.action}`);
  }
  if (retry.tasks.length === 0) p('  （无需补算）');

  return lines.join('\n');
}

// 用重试结果（f64 顺序路径）消解边界项后给出最终交付。
export function completeWithStrict(report) {
  const strictResults = report.compiled.minimumRecompute.items.map(item => ({
    key: item.key,
    precision: 'f64',
    value: report.compiled.references[item.key],
  }));
  return finalizeWithRetry({
    compiled: report.compiled,
    execution: report.execution,
    retryResults: strictResults,
  });
}

function fmt(x) {
  if (Number.isNaN(x)) return 'NaN';
  if (Object.is(x, -0)) return '-0';
  if (typeof x === 'number') return Number.isInteger(x) ? String(x) : x.toPrecision(8);
  return String(x);
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const report = await buildReport(process.argv[2]);
  console.log(renderReport(report));
  if (report.ok) {
    const final2 = completeWithStrict(report);
    console.log('\n== 补算后交付 ==');
    console.log(JSON.stringify(final2.deliveredRanking, null, 2));
    console.log('仍未覆盖:', final2.stillUncovered.length ? JSON.stringify(final2.stillUncovered) : '（无）');
  }
}
