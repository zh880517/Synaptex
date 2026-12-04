#!/usr/bin/env node
/**
 * 对照基线：OpenViking find 文档级 top-5 → 直接 HTTP LLM 生成最小答案。
 * 用来验证“章节网关 + DSH”相对“KB 直接搜索 + LLM”是否有增量。
 */

import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = path.resolve(HERE, '..');
const DEFAULT_QUERIES = path.join(EVAL_DIR, 'queries.jsonl');
const OPENVIKING = 'http://127.0.0.1:1933';
const KB_URI = 'viking://resources/mlbb/battle';
const DOC_CHARS = 1800;

function parseArgs(argv) {
  const opts = {
    queries: DEFAULT_QUERIES,
    out: null,
    limit: undefined,
    topK: 5,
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
    else if (name === 'limit') opts.limit = Number.parseInt(value, 10);
    else if (name === 'top-k') opts.topK = Number.parseInt(value, 10);
    else if (name === 'model') opts.model = value;
    else if (name === 'llm-base') opts.llmBase = value.replace(/\/+$/, '');
    else if (name === 'api-key-env') opts.apiKeyEnv = value;
    else throw new Error(`未知参数: --${name}`);
  }
  const apiKey = process.env[opts.apiKeyEnv]?.trim();
  if (!apiKey) throw new Error(`环境变量 ${opts.apiKeyEnv} 未设置`);
  opts.apiKey = apiKey;
  opts.out ??= path.join(EVAL_DIR, 'runs', 'baseline-answer', `${Date.now()}.jsonl`);
  return opts;
}

async function find(query, topK) {
  const response = await fetch(`${OPENVIKING}/api/v1/search/find`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, target_uri: KB_URI, limit: topK, read_content: true }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`OpenViking HTTP ${response.status}: ${text.slice(0, 200)}`);
  const payload = JSON.parse(text);
  return (Array.isArray(payload?.result?.resources) ? payload.result.resources : [])
    .filter((item) => typeof item?.uri === 'string' && typeof item?.content === 'string')
    .filter((item) => !/\/(?:\.abstract|\.overview)\.md$/i.test(item.uri));
}

async function answer(opts, query, docs) {
  const context = docs.map((doc, index) => `[S${index + 1}] ${doc.uri}\n${doc.content.slice(0, DOC_CHARS)}`).join('\n\n');
  const response = await fetch(`${opts.llmBase}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: opts.model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是战斗代码知识库的最小答案生成器。只输出 JSON：{"answerable":true|false,"points":[{"text":"一句话关键点","citations":["S1"]}]}。只回答 1~5 条直接关键点，总长≤600字；只依据给定文档；不足则 answerable=false。' },
        { role: 'user', content: `问题：${query}\n\nKB 文档：\n${context}` },
      ],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`LLM HTTP ${response.status}: ${text.slice(0, 200)}`);
  const payload = JSON.parse(text);
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('LLM 空 content');
  const parsed = JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  if (parsed.answerable === false) return { points: [], citations: [], chars: 0, tokensEstimate: 0 };
  const points = [];
  for (const raw of Array.isArray(parsed.points) ? parsed.points : []) {
    const text = typeof raw?.text === 'string' ? raw.text.trim() : '';
    const cited = (Array.isArray(raw?.citations) ? raw.citations : [])
      .map((sid) => Number.parseInt(String(sid).replace(/^S/i, ''), 10))
      .filter((index) => Number.isInteger(index) && index >= 1 && index <= docs.length)
      .map((index) => docs[index - 1].uri);
    if (text && cited.length) points.push({ text, citations: cited });
    if (points.length >= 5) break;
  }
  const chars = points.reduce((sum, point) => sum + point.text.length, 0);
  return { points, citations: [...new Set(points.flatMap((point) => point.citations))], chars, tokensEstimate: Math.ceil(chars / 2) };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const queries = readFileSync(opts.queries, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse).slice(0, opts.limit ?? undefined);
  mkdirSync(path.dirname(opts.out), { recursive: true });
  const lines = [];
  const log = createWriteStream(`${opts.out}.server.log`, { flags: 'w' });
  for (const [index, query] of queries.entries()) {
    try {
      const docs = await find(query.question, opts.topK);
      const result = docs.length ? await answer(opts, query.question, docs) : { points: [], citations: [], chars: 0, tokensEstimate: 0 };
      lines.push(JSON.stringify({
        id: query.id,
        granularity: 'doc',
        results: docs.map((doc, i) => ({ kind: 'kb', uri: doc.uri, rank: i + 1 })),
        answer: result,
        context: { snippet_chars: docs.reduce((sum, doc) => sum + Math.min(doc.content.length, DOC_CHARS), 0), answer_chars: result.chars, answer_tokens_estimate: result.tokensEstimate },
        latency_ms: 0,
        tokens: 0,
        source_calls: 1,
        degraded: false,
      }));
    } catch (error) {
      lines.push(JSON.stringify({
        id: query.id, granularity: 'doc', results: [], answer: null,
        context: { snippet_chars: 0, answer_chars: 0, answer_tokens_estimate: 0 },
        latency_ms: 0, tokens: 0, source_calls: 1, degraded: true,
        error: String(error?.message ?? error).slice(0, 300),
      }));
    }
    if ((index + 1) % 10 === 0) log.write(`[${index + 1}/${queries.length}]\n`);
  }
  log.end();
  writeFileSync(opts.out, `${lines.join('\n')}\n`, 'utf8');
  console.log(`wrote ${lines.length} lines -> ${opts.out}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
