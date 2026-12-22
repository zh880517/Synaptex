// 仅供开发。先构建，报告和逐题证据保存在仓库测试目录。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultConfig } from '../dist/src/config.js';
import { makeTempDir } from '../dist/tests/helpers/tmp.js';
import { corpusVersion, qualityCases } from '../dist/tests/helpers/quality-corpus.js';
import { runQuality } from '../dist/tests/helpers/quality-run.js';
import { breakdown, summarize } from '../dist/tests/helpers/quality-report.js';
import { auditCode, citationControls } from '../dist/tests/helpers/quality-experiments.js';

const dir = makeTempDir('quality-report-');
const { gateway, answer } = defaultConfig();
const rounds = 3;
const metadata = { corpusVersion, node: process.version, model: 'extractive-2', gateway, answer, rounds };
const write = (name, value) => writeFileSync(path.join(dir, name + '.json'), JSON.stringify(value, null, 2));
write('metadata', { ...metadata, qualityCases });
console.log(dir);
const comparisons = [];
const standard = { modes: ['auto', 'deep'] };
const plans = Object.entries({
  baseline: {},
  supplement: { ...standard, strategy: 'supplement' },
  organize: { ...standard, strategy: 'organize' },
  strict: { ...standard, citationCheck: 'strict' },
  low: { modes: ['auto'], minScore: 0.25 },
  high: { modes: ['auto'], minScore: 0.6 },
});
const samples = Object.fromEntries(plans.map(([name]) => [name, []]));
for (let round = 1; round <= rounds; round++) {
  // 轮换策略，题目次序不变。每轮新建索引，首个请求不代表进程或真实模型的冷启动。
  const offset = (round - 1) * 2;
  for (const [name, options] of [...plans.slice(offset), ...plans.slice(0, offset)]) {
    const rows = await runQuality(options);
    samples[name].push(...rows.map((row, i) => ({ ...row, round, first: row.mode !== rows[i - 1]?.mode })));
  }
}
const baseline = samples.baseline;
for (const [label, options] of plans) {
  const rows = samples[label];
  const summary = breakdown(rows);
  const changes = rows.flatMap(row => {
    const before = baseline.find(b => b.mode === row.mode && b.id === row.id && b.round === row.round);
    if (row.coverage === before.coverage && row.answered === before.answered && row.recall5 === before.recall5
      && row.misses.join() === before.misses.join()) return [];
    return [{ id: row.id, mode: row.mode, round: row.round, from: before.coverage, to: row.coverage, answered: row.answered,
      previousMisses: before.misses, misses: row.misses }];
  });
  for (const mode of ['auto', 'deep', 'fast', 'workspace']) {
    const s = summary[mode];
    if (!s) continue;
    summary[mode + '/first'] = summarize(rows.filter(r => r.mode === mode && r.first));
    summary[mode + '/subsequent'] = summarize(rows.filter(r => r.mode === mode && !r.first));
    comparisons.push({
      label, mode, n: s.n, recall5: s.recall5, coverage: s.coverage, valid: s.answeredRate,
      single: summary[mode + '/single']?.coverage, multi: summary[mode + '/multi']?.coverage,
      falseAnswer: s.falseAnswerRate, support: s.support, forbidden: s.forbidden, failed: s.failures,
      p50: s.p50, p95: s.p95, extra: s.extraSearches,
    });
  }
  write(label, { options, summary, changes, rows });
  if (rows.some(row => row.forbidden || row.failed || row.missingCitations || row.invalidCitations)) process.exitCode = 1;
}
write('comparisons', comparisons);
console.table(comparisons);
write('conflicts', await citationControls());
write('code-audit', baseline.filter(r => r.mode === 'workspace').map(r => ({
  id: r.id, round: r.round, ...auditCode(r.reads, r.codeAnswer),
})));
const faults = [];
for (const fault of ['offline', 'timeout', 'invalid-citation', 'empty-json', 'grep-error']) {
  const mode = fault === 'grep-error' ? 'workspace' : 'deep';
  const cases = qualityCases.filter(c => c.scene === (mode === 'deep' ? 'single' : mode)).slice(0, 1);
  const [row] = await runQuality({ modes: [mode], fault, cases });
  if (!row.failed || row.answered || row.forbidden) process.exitCode = 1;
  faults.push({ fault, row });
}
write('faults', faults);
