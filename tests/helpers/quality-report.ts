import type { QualityRow } from './quality-run.js';

function fraction(numerator: number, denominator: number) {
  return denominator ? Number((numerator / denominator).toFixed(4)) : null;
}

export function summarize(rows: QualityRow[]) {
  const count = (predicate: (row: QualityRow) => boolean) => rows.filter(predicate).length;
  const sum = (fn: (row: QualityRow) => number) => rows.reduce((total, row) => total + fn(row), 0);
  const times = rows.map(row => row.elapsedMs).sort((a, b) => a - b);
  const percentile = (p: number) => times.length ? Number(times[Math.ceil(p * times.length) - 1]!.toFixed(3)) : null;
  const positives = rows.filter(row => !row.shouldAbstain);
  const negatives = rows.length - positives.length;
  return {
    n: rows.length, failures: count(r => r.failed), timeouts: count(r => r.timeout),
    timeoutRate: fraction(count(r => r.timeout), rows.length),
    degradedRate: fraction(count(r => r.degraded), rows.length), fallback: count(r => r.fallback),
    answeredRate: fraction(positives.filter(r => r.answered).length, positives.length),
    abstainRate: fraction(count(r => r.shouldAbstain && r.abstained && !r.failed), negatives),
    falseAnswerRate: fraction(count(r => r.shouldAbstain && r.points > 0), negatives),
    falseAbstainRate: fraction(count(r => !r.shouldAbstain && r.abstained), positives.length),
    forbidden: sum(r => r.forbidden), missingCitations: sum(r => r.missingCitations),
    invalidCitations: sum(r => r.invalidCitations), invalidGenerated: sum(r => r.invalidGenerated),
    support: fraction(sum(r => r.supported), sum(r => r.points)),
    recall5: fraction(sum(r => r.recall5 ?? 0), count(r => r.recall5 !== null)),
    coverage: fraction(sum(r => r.coverage ?? 0), positives.length),
    p50: percentile(0.5), p95: percentile(0.95),
    modelCalls: sum(r => r.modelCalls), toolCalls: sum(r => r.toolCalls), extraSearches: sum(r => r.extraSearches),
    inputEstimate: sum(r => r.inputEstimate), outputEstimate: sum(r => r.outputEstimate),
  };
}

export function breakdown(rows: QualityRow[]) {
  const groups = new Map<string, QualityRow[]>();
  for (const row of rows) {
    const split = row.holdout ? 'holdout' : 'development';
    const keys = [row.mode, row.mode + '/' + split, row.mode + '/' + row.project];
    if (row.mode !== 'workspace') keys.push(row.mode + '/' + row.scene, row.mode + '/' + split + '/' + row.scene);
    for (const key of keys) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(row);
    }
  }
  return Object.fromEntries([...groups].map(([key, group]) => [key, summarize(group)]));
}
