/** O4 离线对照，同一语料、模型、参数与题序。故障组单独输出。 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultConfig } from '../src/config.js';
import { Gateway } from '../src/gateway.js';
import { corpusVersion } from './helpers/quality-corpus.js';
import { breakdown, summarize } from './helpers/quality-report.js';
import { runQuality, type QualityRow } from './helpers/quality-run.js';
import { makeTempDir } from './helpers/tmp.js';

const strategies = {
  remote: undefined, local: { localOnly: true }, hybrid: { hybrid: true },
  offline: undefined, recovery: { fallback: true },
};
type Strategy = keyof typeof strategies;
const directory = makeTempDir('retrieval-comparison-');
const rows: Record<Strategy, QualityRow[]> = { remote: [], local: [], hybrid: [], offline: [], recovery: [] };
const order: Strategy[] = ['remote', 'local', 'hybrid'];
const rounds = 3;

for (let round = 0; round < rounds; round++) {
  // 轮换策略顺序，减小 JIT 预热差异。故障组与常规质量组互相独立。
  const plan: Strategy[] = [...order.slice(round), ...order.slice(0, round), 'offline', 'recovery'];
  for (const name of plan) {
    const batch = await runQuality({
      modes: ['auto'],
      fault: name === 'offline' || name === 'recovery' ? 'offline' : undefined,
      gateway: options => new Gateway({ ...options, localRetrieval: strategies[name] }),
    });
    rows[name].push(...batch);
    if (batch.some(item => item.forbidden || item.missingCitations
      || (name !== 'offline' && name !== 'recovery' && item.failed))) process.exitCode = 1;
  }
}

const summary: Record<string, unknown> = {};
const table: Record<string, unknown> = {};
for (const name of Object.keys(rows) as Strategy[]) {
  const batch = rows[name];
  const metrics = breakdown(batch);
  const n = batch.length / rounds;
  const cold = batch.filter((_, i) => i % n === 0);
  const hot = batch.filter((_, i) => i % n !== 0);
  const timing = (data: QualityRow[]) => summarize(data.map(r => ({ ...r, elapsedMs: r.searchMs })));
  const search = timing(batch);
  const slowerRecall = new Set<string>();
  const worseAnswers = new Set<string>();
  batch.forEach((item, index) => {
    const base = rows.remote[index]!;
    if ((item.recall5 ?? 0) < (base.recall5 ?? 0)) slowerRecall.add(item.id);
    if ((item.coverage ?? 0) < (base.coverage ?? 0)
      || (item.shouldAbstain && item.answered && !base.answered)) worseAnswers.add(item.id);
  });
  const row = {
    n: batch.length, recall: search.recall5, single: metrics['auto/single']!.coverage,
    multi: metrics['auto/multi']!.coverage, falseAnswer: search.falseAnswerRate, forbidden: search.forbidden,
    failures: search.failures, degraded: batch.filter(x => x.degraded).length,
    searchP50: search.p50, searchP95: search.p95, coldP50: timing(cold).p50, hotP95: timing(hot).p95,
  };
  table[name] = row;
  summary[name] = { ...row, metrics, lostRecall: [...slowerRecall], worseAnswers: [...worseAnswers] };
}
const { gateway, answer } = defaultConfig();
const metadata = { corpusVersion, node: process.version, model: 'extractive-2', gateway, answer, strategies, rounds };
writeFileSync(path.join(directory, 'report.json'), JSON.stringify({ metadata, summary, rows }, null, 2));
console.log(directory);
console.table(table);
