#!/usr/bin/env node
/**
 * LLM 最小答案评测：产品 /api/search 取 top-K section → /api/section 读正文 →
 * LLM 生成 1~5 个关键点（带 source 指针）→ 输出 answer digest。
 *
 * 用途：验证“不是找不到，而是给最少最关键内容”这一目标。
 * 用法：
 *   node eval/kb-qa/adapters/llm-answer.mjs --home <SYNAPTEX_HOME> \
 *     --out eval/kb-qa/runs/answer-llm/<date>.jsonl [--limit 20]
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
const DEFAULT_TOP_K = 15;
const WAIT_TIMEOUT_MS = 30_000;
const SECTION_TEXT_LIMIT = 900;
const ANSWER_CHAR_LIMIT = 600;

const SYSTEM_PROMPT = `你是战斗代码知识库的最小答案生成器。只输出一个 JSON 对象，不要 markdown，不要解释。
输入会给出问题与编号的 KB section（S1、S2...）。
输出格式：
{"answerable": true|false, "points": [{"text": "一句话关键点", "citations": ["S1"]}]}
要求：
- 只回答“问题直接需要的关键点”，1~5 条，总长不超过 ${ANSWER_CHAR_LIMIT} 字；
- 不要背景铺垫、不要大段原文、不要重复问题；
- 每条必须引用支持它的 S 编号，只能引用输入中存在的 section；
- 如果 section 不足以回答，或问题问的是 KB 未记录的内容，answerable=false、points=[]；
- 不要编造输入中没有的结论。`;

function parseArgs(argv) {
  const opts = {
    queries: DEFAULT_QUERIES,
    out: null,
    home: null,
    port: DEFAULT_PORT,
    topK: DEFAULT_TOP_K,
    limit: undefined,
    model: 'deepseek-flash',
    llmBase: 'https://llm.moontontech.net/v1',
    apiKeyEnv: 'LITLLM_API_KEY',
  };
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
    else if (name === 'limit') opts.limit = Number.parseInt(value, 10);
    else if (name === 'model') opts.model = value;
    else if (name === 'llm-base') opts.llmBase = value.replace(/\/+$/, '');
    else if (name === 'api-key-env') opts.apiKeyEnv = value;
    else throw new Error(`未知参数: --${name}`);
  }
  if (!opts.home) throw new Error('必须传 --home');
  const apiKey = process.env[opts.apiKeyEnv]?.trim();
  if (!apiKey) throw new Error(`环境变量 ${opts.apiKeyEnv} 未设置`);
  opts.apiKey = apiKey;
  opts.out ??= path.join(EVAL_DIR, 'runs', 'answer-llm', `${Date.now()}.jsonl`);
  return opts;
}

function readQueries(file) {
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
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

async function postJson(url, body, timeoutMs = 60_000, extraHeaders = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function getJson(url, timeoutMs = 10_000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function llmAnswer(opts, query, sections) {
  const context = sections.map((section, index) => {
    const sid = `S${index + 1}`;
    return `[${sid}] ${section.uri}#${section.heading}\n${section.text.slice(0, SECTION_TEXT_LIMIT)}`;
  }).join('\n\n');
  const payload = await postJson(`${opts.llmBase}/chat/completions`, {
    model: opts.model,
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `问题：${query}\n\nKB sections:\n${context}` },
    ],
  }, 120_000, { authorization: `Bearer ${opts.apiKey}` });
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('LLM 返回空 content');
  const jsonText = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const parsed = JSON.parse(jsonText);
  if (parsed?.answerable === false) {
    return { points: [], citations: [], chars: 0, tokensEstimate: 0, answerable: false };
  }
  const points = [];
  const citations = [];
  for (const raw of Array.isArray(parsed?.points) ? parsed.points : []) {
    if (typeof raw !== 'object' || raw === null) continue;
    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    if (!text) continue;
    const cited = (Array.isArray(raw.citations) ? raw.citations : [])
      .map((sid) => Number.parseInt(String(sid).replace(/^S/i, ''), 10))
      .filter((index) => Number.isInteger(index) && index >= 1 && index <= sections.length)
      .map((index) => `${sections[index - 1].uri}#${sections[index - 1].heading}`);
    if (cited.length === 0) continue;
    points.push({ text, citations: cited });
    citations.push(...cited);
  }
  const chars = points.reduce((sum, point) => sum + point.text.length, 0);
  return { points, citations: [...new Set(citations)], chars, tokensEstimate: Math.ceil(chars / 2), answerable: true };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const queries = readQueries(opts.queries).slice(0, opts.limit ?? undefined);
  mkdirSync(path.dirname(opts.out), { recursive: true });
  const logPath = `${opts.out}.server.log`;
  const logStream = createWriteStream(logPath, { flags: 'w' });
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
    console.error(`llm-answer: ${queries.length} queries, topK=${opts.topK}, home=${opts.home}`);
    for (const [index, query] of queries.entries()) {
      const started = performance.now();
      try {
        const search = await postJson(`${baseUrl}/api/search`, { query: query.question, topK: opts.topK });
        const results = Array.isArray(search.results) ? search.results : [];
        const sections = [];
        for (const result of results) {
          try {
            const section = await getJson(`${baseUrl}/api/section?uri=${encodeURIComponent(result.uri)}&heading=${encodeURIComponent(result.heading)}`);
            sections.push(section);
          } catch { /* 单节缺失不影响 */ }
        }
        const answer = sections.length > 0 ? await llmAnswer(opts, query.question, sections) : {
          points: [], citations: [], chars: 0, tokensEstimate: 0, answerable: false,
        };
        lines.push(JSON.stringify({
          id: query.id,
          granularity: 'section',
          results: results.map((item) => ({ kind: 'kb', uri: item.uri, heading: item.heading, rank: item.rank, score: item.score })),
          answer,
          context: {
            snippet_chars: results.reduce((sum, item) => sum + (item.snippet?.length ?? 0), 0),
            answer_chars: answer.chars,
            answer_tokens_estimate: answer.tokensEstimate,
          },
          latency_ms: Math.round(performance.now() - started),
          tokens: 0,
          source_calls: 1,
          degraded: false,
        }));
      } catch (error) {
        lines.push(JSON.stringify({
          id: query.id, granularity: 'section', results: [], answer: null,
          context: { snippet_chars: 0, answer_chars: 0, answer_tokens_estimate: 0 },
          latency_ms: Math.round(performance.now() - started), tokens: 0, source_calls: 1, degraded: true,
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

await main();
