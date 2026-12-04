#!/usr/bin/env node
/**
 * 产品最小答案评测：启动真实 synaptex start，逐条打 /api/answer。
 * 输出含 answer/results/context 的 run，供 answer-score / judge-answers 使用。
 */

import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = path.resolve(ADAPTER_DIR, '..');
const REPO_ROOT = path.resolve(EVAL_DIR, '..', '..');
const DEFAULT_QUERIES = path.join(EVAL_DIR, 'queries.jsonl');
const DEFAULT_PORT = 4318;
const WAIT_TIMEOUT_MS = 30_000;

function parseArgs(argv) {
  const opts = { queries: DEFAULT_QUERIES, out: null, home: null, port: DEFAULT_PORT, topK: 15 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (eq === -1) { value = argv[i + 1]; i += 1; }
    if (name === 'queries') opts.queries = path.resolve(value);
    else if (name === 'out') opts.out = path.resolve(value);
    else if (name === 'home') opts.home = path.resolve(value);
    else if (name === 'port') opts.port = Number.parseInt(value, 10);
    else if (name === 'top-k') opts.topK = Number.parseInt(value, 10);
    else throw new Error(`未知参数: --${name}`);
  }
  if (!opts.home) throw new Error('必须传 --home');
  if (!process.env.LITLLM_API_KEY) throw new Error('环境变量 LITLLM_API_KEY 未设置');
  opts.out ??= path.join(EVAL_DIR, 'runs', 'product-answer', `${Date.now()}.jsonl`);
  return opts;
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
  throw new Error('等待 /health 超时');
}

async function postAnswer(baseUrl, query, topK) {
  const response = await fetch(`${baseUrl}/api/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, topK }),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const queries = readFileSync(opts.queries, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
  mkdirSync(path.dirname(opts.out), { recursive: true });
  const logStream = createWriteStream(`${opts.out}.server.log`, { flags: 'w' });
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
    console.error(`product-answer: ${queries.length} queries, home=${opts.home}`);
    for (const [index, query] of queries.entries()) {
      try {
        const payload = await postAnswer(baseUrl, query.question, opts.topK);
        const results = Array.isArray(payload.results) ? payload.results : [];
        lines.push(JSON.stringify({
          id: query.id,
          granularity: 'section',
          results: results.map((item) => ({ kind: 'kb', uri: item.uri, heading: item.heading, rank: item.rank, score: item.score })),
          answer: payload.answer ?? null,
          mode: payload.mode ?? null,
          context: {
            snippet_chars: results.reduce((sum, item) => sum + (item.snippet?.length ?? 0), 0),
            answer_chars: payload.answer?.chars ?? 0,
            answer_tokens_estimate: payload.answer?.tokensEstimate ?? 0,
          },
          latency_ms: payload.latencyMs ?? 0,
          tokens: 0,
          source_calls: 1,
          degraded: payload.degraded === true,
          ...(payload.error ? { error: payload.error } : {}),
        }));
      } catch (error) {
        lines.push(JSON.stringify({
          id: query.id, granularity: 'section', results: [], answer: null,
          context: { snippet_chars: 0, answer_chars: 0, answer_tokens_estimate: 0 },
          latency_ms: 0, tokens: 0, source_calls: 1, degraded: true,
          error: String(error?.message ?? error).slice(0, 300),
        }));
      }
      if ((index + 1) % 10 === 0 || index === queries.length - 1) {
        console.error(`[${index + 1}/${queries.length}]`);
      }
    }
  } finally {
    child.kill('SIGTERM');
    logStream.end();
  }
  writeFileSync(opts.out, `${lines.join('\n')}\n`, 'utf8');
  console.error(`wrote ${lines.length} lines -> ${opts.out}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
