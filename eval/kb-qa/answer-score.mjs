#!/usr/bin/env node
/**
 * 最小答案（answer digest）评分：关键点覆盖率 / 指针精确率 / 上下文压缩率。
 *
 * 输入：queries.jsonl（或 queries.m1.jsonl 等扩展集）+ 产品 gateway 的 run（含 answer/context）。
 * 用法：node eval/kb-qa/answer-score.mjs --queries <queries.jsonl> --run <run.jsonl> --out <report.md>
 *
 * M1.1 扩展：summary 增加 modeCounts（fast/deep/auto/other）、avgLatencyMs、degradedRows；
 * 每 query 增加 mode/latency/degraded。这三个运行指标按“参与打分的 queries”统计（与覆盖/精确率同口径，
 * 负样本与无 answer_points 的 query 不参与）；老 run 无 mode 字段时归入 other，无 latency 记为 —，
 * 无 degraded 字段按 false。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_QUERIES = path.join(HERE, 'queries.jsonl');
const COVER_THRESHOLD = 0.6;
const PRECISION_THRESHOLD = 0.5;
const MODE_BUCKETS = ['fast', 'deep', 'auto', 'other'];

function normalizeMode(row) {
  const mode = typeof row?.mode === 'string' ? row.mode.trim().toLowerCase() : '';
  return MODE_BUCKETS.includes(mode) ? mode : 'other';
}

function normalizeLatency(row) {
  return Number.isFinite(row?.latency_ms) ? row.latency_ms : null;
}

function normalizeDegraded(row) {
  return row?.degraded === true;
}

function parseArgs(argv) {
  const opts = { queries: DEFAULT_QUERIES, run: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (eq === -1) { value = argv[i + 1]; i += 1; }
    if (name === 'queries') opts.queries = path.resolve(value);
    else if (name === 'run') opts.run = path.resolve(value);
    else if (name === 'out') opts.out = path.resolve(value);
    else throw new Error(`未知参数: --${name}`);
  }
  if (!opts.run) throw new Error('必须传 --run');
  return opts;
}

function tokenize(text) {
  const out = new Set();
  const source = String(text ?? '');
  for (const match of source.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0];
    for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
  }
  for (const match of source.matchAll(/[A-Za-z0-9_]{2,}/g)) out.add(match[0].toLowerCase());
  return out;
}

function containment(expected, actual) {
  const e = tokenize(expected);
  if (e.size === 0) return 0;
  const a = tokenize(actual);
  let hit = 0;
  for (const token of e) if (a.has(token)) hit += 1;
  return hit / e.size;
}

function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value) {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const queries = readFileSync(opts.queries, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const rows = readFileSync(opts.run, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const records = [];
  for (const query of queries) {
    if (query.negative || !Array.isArray(query.answer_points) || query.answer_points.length === 0) continue;
    const row = rowById.get(query.id);
    if (!row) continue;
    const returned = Array.isArray(row.answer?.points) ? row.answer.points.map((point) => point.text) : [];
    const expected = query.answer_points;
    const pointHits = expected.map((point) => Math.max(0, ...returned.map((text) => containment(point, text))));
    const covered = pointHits.filter((score) => score >= COVER_THRESHOLD).length;
    const precisionHits = returned.filter((text) => Math.max(0, ...expected.map((point) => containment(point, text))) >= PRECISION_THRESHOLD).length;
    records.push({
      id: query.id,
      type: query.type,
      expectedCount: expected.length,
      returnedCount: returned.length,
      covered,
      pointCoverage: covered / expected.length,
      precision: returned.length ? precisionHits / returned.length : null,
      answerChars: row.answer?.chars ?? 0,
      answerTokens: row.answer?.tokensEstimate ?? 0,
      snippetChars: row.context?.snippet_chars ?? null,
      mode: normalizeMode(row),
      latency: normalizeLatency(row),
      degraded: normalizeDegraded(row),
    });
  }
  const negatives = queries.filter((query) => query.negative).map((query) => rowById.get(query.id)).filter(Boolean);
  const modeCounts = Object.fromEntries(MODE_BUCKETS.map((mode) => [mode, 0]));
  for (const row of records) modeCounts[row.mode] += 1;
  const summary = {
    queries: records.length,
    expectedPoints: records.reduce((sum, row) => sum + row.expectedCount, 0),
    coveredPoints: records.reduce((sum, row) => sum + row.covered, 0),
    avgPointCoverage: round(mean(records.map((row) => row.pointCoverage))),
    avgPrecision: round(mean(records.map((row) => row.precision).filter((value) => value !== null))),
    avgAnswerChars: round(mean(records.map((row) => row.answerChars))),
    avgSnippetChars: round(mean(records.map((row) => row.snippetChars).filter((value) => value !== null))),
    avgAnswerTokens: round(mean(records.map((row) => row.answerTokens))),
    negativeRows: negatives.length,
    negativeEmptyAnswers: negatives.filter((row) => !row.answer || row.answer.points.length === 0).length,
    modeCounts,
    avgLatencyMs: round(mean(records.map((row) => row.latency).filter((value) => value !== null))),
    degradedRows: records.filter((row) => row.degraded).length,
  };
  summary.contextReduction = summary.avgSnippetChars && summary.avgAnswerChars !== null
    ? round(1 - summary.avgAnswerChars / summary.avgSnippetChars)
    : null;

  const byType = new Map();
  for (const row of records) {
    const bucket = byType.get(row.type) ?? [];
    bucket.push(row);
    byType.set(row.type, bucket);
  }
  const lines = [
    '# 最小答案评分报告',
    '',
    `- 查询集：\`${opts.queries}\``,
    `- 运行：\`${opts.run}\``,
    `- 覆盖阈值：期望点被返回点 token 覆盖率 ≥ ${COVER_THRESHOLD}`,
    `- 精确阈值：返回点对任一期望点覆盖率 ≥ ${PRECISION_THRESHOLD}`,
    '',
    '## 总体',
    '',
    `| 指标 | 值 |`,
    `| :--- | ---: |`,
    `| 参与打分 queries | ${summary.queries} |`,
    `| 期望关键点 / 覆盖 | ${summary.coveredPoints} / ${summary.expectedPoints} |`,
    `| 关键点覆盖率 | ${summary.avgPointCoverage ?? '—'} |`,
    `| 返回点精确率 | ${summary.avgPrecision ?? '—'} |`,
    `| 平均 answer 字符数 | ${summary.avgAnswerChars ?? '—'} |`,
    `| 平均 snippet 字符数 | ${summary.avgSnippetChars ?? '—'} |`,
    `| 上下文压缩率 | ${summary.contextReduction === null ? '—' : `${(summary.contextReduction * 100).toFixed(1)}%`} |`,
    `| 平均 answer token 估算 | ${summary.avgAnswerTokens ?? '—'} |`,
    `| 负样本空答案 | ${summary.negativeEmptyAnswers} / ${summary.negativeRows} |`,
    '',
    '## 模式与延迟',
    '',
    '统计口径：参与打分的 queries（非负样本且有 answer_points、且 run 中有对应行）；老 run 无 mode 归入 other，无 latency 显示 —，无 degraded 字段按 false。',
    '',
    `| 指标 | 值 |`,
    `| :--- | ---: |`,
    `| mode fast / deep / auto / other | ${summary.modeCounts.fast} / ${summary.modeCounts.deep} / ${summary.modeCounts.auto} / ${summary.modeCounts.other} |`,
    `| 平均延迟 (ms) | ${summary.avgLatencyMs ?? '—'} |`,
    `| degraded 行 | ${summary.degradedRows} |`,
    '',
    '## 按类型',
    '',
    '| type | n | 关键点覆盖 | 精确率 | answer chars |',
    '| :--- | ---: | ---: | ---: | ---: |',
  ];
  for (const [type, bucket] of [...byType.entries()].sort()) {
    lines.push(`| ${type} | ${bucket.length} | ${round(mean(bucket.map((row) => row.pointCoverage))) ?? '—'} | ${round(mean(bucket.map((row) => row.precision).filter((value) => value !== null))) ?? '—'} | ${round(mean(bucket.map((row) => row.answerChars))) ?? '—'} |`);
  }
  lines.push('', '## 每 query', '', '| id | type | 覆盖 | 精确率 | answer chars | mode | latency (ms) | degraded |', '| :--- | :--- | ---: | ---: | ---: | :--- | ---: | :--- |');
  for (const row of records) {
    lines.push(`| ${row.id} | ${row.type} | ${row.covered}/${row.expectedCount} | ${row.precision === null ? '—' : row.precision.toFixed(2)} | ${row.answerChars} | ${row.mode} | ${row.latency ?? '—'} | ${row.degraded} |`);
  }

  const report = `${lines.join('\n')}\n`;
  if (opts.out) {
    writeFileSync(opts.out, report, 'utf8');
    writeFileSync(opts.out.replace(/\.md$/, '.json'), `${JSON.stringify({ summary, records }, null, 2)}\n`, 'utf8');
    console.log(`wrote ${opts.out}`);
  } else {
    process.stdout.write(report);
  }
  console.log(JSON.stringify(summary));
}

main();
