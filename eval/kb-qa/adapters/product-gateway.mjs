#!/usr/bin/env node
/**
 * 产品 gateway 评测适配器：启动真实 `synaptex start`，逐条打 /api/search。
 *
 * 用途：用产品代码（索引 + active units + OpenViking 候选 + 章节重排）跑 KB QA 80 条，
 * 输出 scorer v2 契约的 run JSONL；这是“产品实现”而不是评测原型。
 *
 * 用法（仓库根目录）：
 *   node eval/kb-qa/adapters/product-gateway.mjs \
 *     --home %TEMP%\synaptex-eval-units --out eval/kb-qa/runs/product-units/<date>.jsonl
 */

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = path.resolve(ADAPTER_DIR, '..');
const REPO_ROOT = path.resolve(EVAL_DIR, '..', '..');
const DEFAULT_QUERIES = path.join(EVAL_DIR, 'queries.jsonl');
const DEFAULT_PORT = 4318;
const WAIT_TIMEOUT_MS = 30_000;

function parseArgs(argv) {
  const opts = { queries: DEFAULT_QUERIES, out: null, home: null, port: DEFAULT_PORT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (eq === -1) {
      if (i + 1 >= argv.length) throw new Error(`--${name} 缺少取值`);
      value = argv[i + 1];
      i += 1;
    }
    if (name === 'queries') opts.queries = path.resolve(process.cwd(), value);
    else if (name === 'out') opts.out = path.resolve(process.cwd(), value);
    else if (name === 'home') opts.home = path.resolve(process.cwd(), value);
    else if (name === 'port') opts.port = Number.parseInt(value, 10);
    else throw new Error(`未知参数: --${name}`);
  }
  if (!opts.home) throw new Error('必须传 --home（评测用 SYNAPTEX_HOME）');
  if (!Number.isInteger(opts.port) || opts.port < 1) throw new Error('--port 非法');
  opts.out ??= path.join(EVAL_DIR, 'runs', 'product-gateway', `product-${Date.now()}.jsonl`);
  return opts;
}

function readQueries(file) {
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

async function waitHealth(baseUrl, child) {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`synaptex start 提前退出（code=${child.exitCode}）`);
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`等待 ${baseUrl}/health 超时`);
}

async function search(baseUrl, query, topK) {
  const response = await fetch(`${baseUrl}/api/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, topK }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const queries = readQueries(opts.queries);
  mkdirSync(path.dirname(opts.out), { recursive: true });
  const logPath = `${opts.out}.server.log`;
  const logStream = await import('node:fs').then(({ createWriteStream }) => createWriteStream(logPath, { flags: 'w' }));
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'dist', 'src', 'cli.js'), 'start'], {
    cwd: REPO_ROOT,
    env: { ...process.env, SYNAPTEX_HOME: opts.home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);
  const baseUrl = `http://127.0.0.1:${opts.port}`;
  const lines = [];
  try {
    await waitHealth(baseUrl, child);
    console.error(`product-gateway: ${queries.length} queries, home=${opts.home}`);
    for (const [index, query] of queries.entries()) {
      const started = performance.now();
      try {
        const payload = await search(baseUrl, query.question);
        const results = (payload.results ?? []).map((item) => ({
          kind: 'kb', uri: item.uri, heading: item.heading, rank: item.rank, score: item.score, snippet: item.snippet,
        }));
        const answer = payload.answer ?? null;
        lines.push(JSON.stringify({
          id: query.id,
          granularity: 'section',
          results: results.map(({ snippet, ...rest }) => rest),
          answer,
          context: {
            snippet_chars: results.reduce((sum, item) => sum + (item.snippet?.length ?? 0), 0),
            answer_chars: answer?.chars ?? 0,
            answer_tokens_estimate: answer?.tokensEstimate ?? 0,
          },
          latency_ms: payload.latencyMs ?? Math.round(performance.now() - started),
          tokens: 0,
          source_calls: 1,
          degraded: payload.degraded === true,
          ...(payload.error ? { error: payload.error } : {}),
        }));
      } catch (error) {
        lines.push(JSON.stringify({
          id: query.id, granularity: 'section', results: [], latency_ms: Math.round(performance.now() - started),
          tokens: 0, source_calls: 1, degraded: true, error: String(error?.message ?? error).slice(0, 300),
        }));
      }
      if ((index + 1) % 20 === 0 || index === queries.length - 1) {
        console.error(`[${index + 1}/${queries.length}]`);
      }
    }
  } finally {
    child.kill('SIGTERM');
    logStream.end();
  }
  writeFileSync(opts.out, `${lines.join('\n')}\n`, 'utf8');
  console.error(`wrote ${lines.length} lines -> ${opts.out} (server log: ${logPath})`);
}

await main();
