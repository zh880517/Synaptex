#!/usr/bin/env node
/**
 * baseline-kb 适配器：逐条问题调用 OpenViking find，取 KB 文档级 top-k。
 *
 * 契约（docs/kb-qa-probe-design.md §7、eval/kb-qa/systems.json 的 runContract）：
 *   每条 query 输出一行 JSON：
 *   { id, granularity:"doc", results: [{kind:"kb", uri, rank, score}], latency_ms, tokens:0, source_calls:1, degraded:false }
 *   单条请求失败时 results 为空、degraded 为 true 并附 error；整批不中断，无结果也照样写一行。
 *
 * 说明：baseline 是文档级结果（viking://.../xxx.md），不带 heading。这是预期行为，
 * 适配器不编造 heading；章节级命中留给后续 gateway / heading 切分评测。
 *
 * 用法（在仓库根目录执行；零依赖，Node >= 18 的全局 fetch）：
 *   node eval/kb-qa/adapters/openviking-baseline.mjs
 *   node eval/kb-qa/adapters/openviking-baseline.mjs --queries eval/kb-qa/queries.jsonl \
 *        --out eval/kb-qa/runs/baseline-kb/2026-12-04-5de72c4.jsonl \
 *        --base-url http://127.0.0.1:1933 --limit 5
 *
 * 默认输出：eval/kb-qa/runs/baseline-kb/<YYYY-MM-DD>-<git短commit>.jsonl（拿不到 commit 用 unknown）。
 * --target-uri 传空字符串（--target-uri ""）表示不限定检索范围；默认 viking://resources/mlbb/battle。
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = path.resolve(ADAPTER_DIR, '..');
const REPO_ROOT = path.resolve(EVAL_DIR, '..', '..');

const DEFAULT_QUERIES = path.join(EVAL_DIR, 'queries.jsonl');
const DEFAULT_BASE_URL = 'http://127.0.0.1:1933';
const DEFAULT_LIMIT = 5;
const DEFAULT_TARGET_URI = 'viking://resources/mlbb/battle';
const REQUEST_TIMEOUT_MS = 15_000;
const FIND_PATH = '/api/v1/search/find';

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function printUsage() {
  console.error(`用法: node eval/kb-qa/adapters/openviking-baseline.mjs [选项]

选项:
  --queries <path>       查询 JSONL 文件（默认 ${DEFAULT_QUERIES}）
  --out <path>           输出 JSONL 文件（默认 eval/kb-qa/runs/baseline-kb/<日期>-<git短commit>.jsonl）
  --base-url <url>       OpenViking base URL（默认 ${DEFAULT_BASE_URL}）
  --limit <n>            每条问题取 top-n（默认 ${DEFAULT_LIMIT}）
  --target-uri <uri>     检索范围；空字符串表示不限定（默认 ${DEFAULT_TARGET_URI}）
  -h, --help             显示本帮助`);
}

function parseArgs(argv) {
  const opts = {
    queries: DEFAULT_QUERIES,
    out: null,
    baseUrl: DEFAULT_BASE_URL,
    limit: DEFAULT_LIMIT,
    targetUri: DEFAULT_TARGET_URI,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      printUsage();
      process.exit(0);
    }
    if (!arg.startsWith('--')) fail(`未知参数: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (eq === -1) {
      if (i + 1 >= argv.length) fail(`参数 --${name} 缺少取值`);
      value = argv[i + 1];
      i += 1;
    }
    switch (name) {
      case 'queries':
        opts.queries = path.resolve(process.cwd(), value);
        break;
      case 'out':
        opts.out = path.resolve(process.cwd(), value);
        break;
      case 'base-url':
        opts.baseUrl = value;
        break;
      case 'limit':
        opts.limit = Number.parseInt(value, 10);
        break;
      case 'target-uri':
        opts.targetUri = value;
        break;
      default:
        fail(`未知参数: --${name}`);
    }
  }

  if (!Number.isInteger(opts.limit) || opts.limit < 1) fail(`--limit 必须是正整数，收到: ${opts.limit}`);
  let parsedUrl;
  try {
    parsedUrl = new URL(opts.baseUrl);
  } catch {
    fail(`--base-url 不是合法 URL: ${opts.baseUrl}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    fail(`--base-url 只支持 http/https: ${opts.baseUrl}`);
  }
  opts.baseUrl = opts.baseUrl.replace(/\/+$/, '');
  return opts;
}

function gitShortCommit() {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || 'unknown';
  } catch {
    return 'unknown';
  }
}

function localDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 读取 queries.jsonl；格式错误属于输入问题，直接失败（不静默丢 query）。 */
function readQueries(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    fail(`读取 queries 失败 ${file}: ${err.message}`);
  }
  const queries = [];
  raw.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch (err) {
      fail(`${file}:${index + 1} 不是合法 JSON: ${err.message}`);
    }
    if (typeof row?.id !== 'string' || row.id.length === 0) fail(`${file}:${index + 1} 缺少字符串字段 id`);
    if (typeof row?.question !== 'string' || row.question.length === 0) {
      fail(`${file}:${index + 1} (${row.id}) 缺少字符串字段 question`);
    }
    queries.push({ id: row.id, question: row.question });
  });
  if (queries.length === 0) fail(`queries 文件为空: ${file}`);
  return queries;
}

function roundScore(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : null;
}

function truncate(text, max = 300) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function describeError(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return `request timed out after ${REQUEST_TIMEOUT_MS}ms`;
  }
  return truncate(err?.message ?? String(err));
}

/**
 * 单条检索。不抛错：失败转为 {results: [], degraded: true, error}。
 * 只取 result.resources（baseline-kb = 纯 KB 文档检索）；result.memories / result.skills 忽略。
 */
async function searchOne(opts, question) {
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  try {
    const body = { query: question, limit: opts.limit };
    if (opts.targetUri) body.target_uri = opts.targetUri;

    const response = await fetch(`${opts.baseUrl}${FIND_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`OpenViking HTTP ${response.status} ${response.statusText}: ${truncate(text, 200)}`);
    }

    let payload;
    try {
      payload = JSON.parse(text);
    } catch (err) {
      throw new Error(`OpenViking 返回非 JSON: ${err.message}`);
    }
    // 兼容 {status, result:{resources}} 与直接 {resources} 两种包裹。
    const result = payload && typeof payload === 'object' && payload.result ? payload.result : payload;
    const resources = Array.isArray(result?.resources) ? result.resources : [];
    const results = resources
      .filter((item) => typeof item?.uri === 'string' && item.uri.length > 0)
      // OpenViking 会为目录生成 .abstract.md / .overview.md 虚拟摘要节点；
      // 它们不在 datasets 的 KB 文件清单内，且永远不可能命中标签，过滤掉以保持结果空间一致。
      .filter((item) => !/\/(?:\.abstract|\.overview)\.md$/i.test(item.uri))
      .slice(0, opts.limit)
      .map((item, index) => ({
        kind: 'kb',
        uri: item.uri,
        rank: index + 1,
        score: roundScore(item.score),
      }));
    return { results, degraded: false, latencyMs: elapsed() };
  } catch (err) {
    return { results: [], degraded: true, error: describeError(err), latencyMs: elapsed() };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const queries = readQueries(opts.queries);
  const outPath =
    opts.out ?? path.join(EVAL_DIR, 'runs', 'baseline-kb', `${localDate()}-${gitShortCommit()}.jsonl`);
  try {
    mkdirSync(path.dirname(outPath), { recursive: true });
  } catch (err) {
    fail(`创建输出目录失败 ${path.dirname(outPath)}: ${err.message}`);
  }

  console.error(
    `baseline-kb: ${queries.length} 条 query, find ${opts.baseUrl}${FIND_PATH}` +
      `${opts.targetUri ? `, target=${opts.targetUri}` : ''}, limit=${opts.limit}`,
  );

  const lines = [];
  let okCount = 0;
  let degradedCount = 0;
  const batchStartedAt = performance.now();

  // 串行执行：避免并发互相影响单条延迟，baseline 的 latency 才有可比性。
  for (let i = 0; i < queries.length; i += 1) {
    const query = queries[i];
    const search = await searchOne(opts, query.question);
    const record = {
      id: query.id,
      granularity: 'doc',
      results: search.results,
      latency_ms: search.latencyMs,
      tokens: 0,
      source_calls: 1,
      degraded: search.degraded,
    };
    if (search.degraded) record.error = search.error;

    lines.push(JSON.stringify(record));
    if (search.degraded) degradedCount += 1;
    else okCount += 1;

    const status = search.degraded
      ? `DEGRADED (${search.error})`
      : `ok ${search.results.length} results`;
    console.error(`[${i + 1}/${queries.length}] ${query.id} ${status} ${search.latencyMs}ms`);
  }

  if (lines.length !== queries.length) fail(`内部错误: 输出行数 ${lines.length} != query 数 ${queries.length}`);

  try {
    writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  } catch (err) {
    fail(`写入输出失败 ${outPath}: ${err.message}`);
  }

  const totalMs = Math.round(performance.now() - batchStartedAt);
  console.error(`wrote ${lines.length} lines -> ${outPath}`);
  console.error(`summary: ok=${okCount} degraded=${degradedCount} total=${totalMs}ms`);
}

await main();
