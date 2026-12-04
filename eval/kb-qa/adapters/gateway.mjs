#!/usr/bin/env node
/**
 * gateway 适配器（评测用最小实现）。
 *
 * 当前实现 mode=no-graph：
 *   1) OpenViking find 多取候选（默认 limit 20，read_content=true）；
 *   2) 按 KB 文档的 ##/### 标题切 section；
 *   3) 用文档分 + 查询/标题/正文的词面覆盖做 section 级重排；
 *   4) 每篇文档最多取 2 个 section，输出 top-k section 指针（granularity=section）。
 *
 * 这是为了先回答“章节级指针 + 轻量融合能否超过 baseline docRecall”，
 * 不是最终 Engram 图实现；full/no-tools/engram-only 会在后续版本接入。
 *
 * 用法（仓库根目录）：
 *   node eval/kb-qa/adapters/gateway.mjs --mode no-graph \
 *     --queries eval/kb-qa/queries.jsonl \
 *     --out eval/kb-qa/runs/gateway-no-graph/<date>-<commit>.jsonl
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
const FIND_PATH = '/api/v1/search/find';
const REQUEST_TIMEOUT_MS = 20_000;

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {
    mode: 'no-graph',
    queries: DEFAULT_QUERIES,
    out: null,
    baseUrl: DEFAULT_BASE_URL,
    limit: 20,
    topk: 5,
    maxPerDoc: 2,
    docWeight: 0.45,
    lexWeight: 0.55,
    hBonus: 0.15,
    bBonus: 0.03,
    minLexical: 0,
    existenceGate: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      console.error('用法: node eval/kb-qa/adapters/gateway.mjs [--mode no-graph] [--queries <path>] [--out <path>] [--base-url <url>] [--limit <n>] [--topk <n>]');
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
      case 'mode': opts.mode = value; break;
      case 'queries': opts.queries = path.resolve(process.cwd(), value); break;
      case 'out': opts.out = path.resolve(process.cwd(), value); break;
      case 'base-url': opts.baseUrl = value.replace(/\/+$/, ''); break;
      case 'limit': opts.limit = Number.parseInt(value, 10); break;
      case 'topk': opts.topk = Number.parseInt(value, 10); break;
      case 'max-per-doc': opts.maxPerDoc = Number.parseInt(value, 10); break;
      case 'doc-weight': opts.docWeight = Number(value); break;
      case 'lex-weight': opts.lexWeight = Number(value); break;
      case 'h-bonus': opts.hBonus = Number(value); break;
      case 'b-bonus': opts.bBonus = Number(value); break;
      case 'min-lexical': opts.minLexical = Number(value); break;
      case 'existence-gate': opts.existenceGate = value !== 'false'; break;
      default: fail(`未知参数: --${name}`);
    }
  }
  if (opts.mode !== 'no-graph') fail(`mode=${opts.mode} 尚未实现；当前只支持 no-graph`);
  if (!Number.isInteger(opts.limit) || opts.limit < opts.topk || opts.limit > 50) fail('--limit 需为 [topk,50] 的整数');
  if (!Number.isInteger(opts.topk) || opts.topk < 1) fail('--topk 需为正整数');
  if (!Number.isInteger(opts.maxPerDoc) || opts.maxPerDoc < 1) fail('--max-per-doc 需为正整数');
  if (!Number.isFinite(opts.minLexical) || opts.minLexical < 0 || opts.minLexical > 1) fail('--min-lexical 需在 [0,1]');
  return opts;
}

function gitShortCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || 'unknown';
  } catch { return 'unknown'; }
}

function localDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function readQueries(file) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch (err) { fail(`读取 queries 失败 ${file}: ${err.message}`); }
  const rows = raw.split(/\r?\n/).filter((line) => line.trim()).map((line, i) => {
    try { return JSON.parse(line); } catch (err) { fail(`${file}:${i + 1} 非法 JSON: ${err.message}`); }
  });
  if (rows.length === 0) fail('queries 为空');
  return rows;
}

/** CJK 连续段切 bigram；再加 Intl.Segmenter 的中文词；ASCII/下划线标识整体小写。 */
const WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });
function tokenize(text) {
  const out = new Set();
  const source = String(text ?? '');
  let run = '';
  const flush = () => {
    if (!run) return;
    if (run.length === 1) out.add(run);
    else for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
    run = '';
  };
  for (const ch of source) {
    if (/[\u4e00-\u9fff]/.test(ch)) { run += ch; continue; }
    flush();
  }
  flush();
  for (const part of WORD_SEGMENTER.segment(source)) {
    const word = part.segment.trim();
    if (word.length >= 2 && /[\u4e00-\u9fffA-Za-z0-9_]/.test(word)) out.add(word.toLowerCase());
  }
  for (const word of source.matchAll(/[A-Za-z0-9_]{2,}/g)) out.add(word[0].toLowerCase());
  return out;
}

function coverage(queryTokens, targetTokens) {
  if (queryTokens.size === 0) return 0;
  let hit = 0;
  for (const token of queryTokens) if (targetTokens.has(token)) hit += 1;
  return hit / queryTokens.size;
}

function parseSections(content) {
  const lines = String(content ?? '').split(/\r?\n/);
  const sections = [];
  let current = null;
  let title = '';
  for (const line of lines) {
    const h1 = /^#\s+(.*)$/.exec(line);
    if (h1) { title = h1[1].trim(); continue; }
    const h = /^(#{2,3})\s+(.*)$/.exec(line);
    if (h) {
      if (current) sections.push(current);
      current = { heading: h[2].trim(), level: h[1].length, body: [] };
      continue;
    }
    if (current) current.body.push(line);
  }
  if (current) sections.push(current);
  if (sections.length === 0) sections.push({ heading: title || '全文', level: 1, body: lines });
  return sections.map((s) => ({ heading: s.heading, text: s.body.join('\n') }));
}

function round(value) { return Math.round(value * 1e6) / 1e6; }

const EXISTENCE_PATTERN = /是否(?:记录|支持|覆盖|包含|有)(?:了)?(.+)$/;
const EXISTENCE_STOP = new Set([
  '是否', '记录', '支持', '覆盖', '包含', '有', '了', '的', '与', '和', '及',
  '在', '中', '里', '内', '流程', '步骤', '方案', '算法', '配置', '参数', '表',
  '系统', '相关', '介绍', '说明', '文档', '知识库', 'kb', '什么', '哪些',
  '如何', '能', '可以', '会', '怎么', '一个', '这个', '那个',
]);

function isExistenceQuestion(query) {
  return EXISTENCE_PATTERN.test(String(query ?? ''));
}

function existenceSubjectTokens(query) {
  const match = EXISTENCE_PATTERN.exec(String(query ?? ''));
  if (!match) return new Set();
  const subject = match[1].replace(/[？?。].*$/, '').trim();
  return new Set([...tokenize(subject)].filter((token) => !EXISTENCE_STOP.has(token) && token.length >= 2));
}

/**
 * 存在性问题的“可回答性”校验：问题问“KB 是否记录 X”，
 * 要求某个 section 覆盖 X 的主要内容词（默认 ≥0.8），否则明确弃权。
 * 普通检索问题不走这个 gate。
 */
function answerableByExistence(query, sections) {
  const queryTokens = existenceSubjectTokens(query);
  if (queryTokens.size === 0) return true;
  for (const section of sections) {
    const sectionTokens = tokenize(`${section.heading}\n${section.text.slice(0, 8000)}`);
    let hit = 0;
    for (const token of queryTokens) if (sectionTokens.has(token)) hit += 1;
    if (hit / queryTokens.size >= 0.8) return true;
  }
  return false;
}

async function find(opts, query) {
  const body = {
    query,
    target_uri: 'viking://resources/mlbb/battle',
    limit: opts.limit,
    read_content: true,
  };
  const response = await fetch(`${opts.baseUrl}${FIND_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`OpenViking HTTP ${response.status}: ${text.slice(0, 200)}`);
  const payload = JSON.parse(text);
  const resources = Array.isArray(payload?.result?.resources) ? payload.result.resources : [];
  return resources
    .filter((r) => typeof r?.uri === 'string' && typeof r?.content === 'string')
    .filter((r) => !/\/(?:\.abstract|\.overview)\.md$/i.test(r.uri));
}

function rankSections(query, resources, opts) {
  const qTokens = tokenize(query);
  const candidates = [];
  const allSections = [];
  for (const doc of resources) {
    const docScore = typeof doc.score === 'number' ? doc.score : 0;
    for (const section of parseSections(doc.content)) {
      allSections.push(section);
      const headingTokens = tokenize(section.heading);
      const bodyTokens = tokenize(section.text.slice(0, 6000));
      const hCov = coverage(qTokens, headingTokens);
      const bCov = coverage(qTokens, bodyTokens);
      const lexical = 0.75 * hCov + 0.25 * bCov;
      // 文档相似度 + 章节词面覆盖；标题命中单独加分。
      const score = opts.docWeight * docScore + opts.lexWeight * lexical + opts.hBonus * hCov + opts.bBonus * bCov;
      candidates.push({
        uri: doc.uri,
        heading: section.heading,
        score: round(score),
        docScore: round(docScore),
        lexical: round(lexical),
      });
    }
  }
  // 仅对“KB 是否记录 X”这类存在性问题做可回答性校验；普通检索仍返回 top-k。
  if (opts.existenceGate && isExistenceQuestion(query) && !answerableByExistence(query, allSections)) {
    return [];
  }
  candidates.sort((a, b) => b.score - a.score || (a.uri < b.uri ? -1 : 1));
  // 默认每篇文档最多 1 个 section；--max-per-doc 可放宽，用于观察 sectionRecall 上限。
  const picked = [];
  const perDoc = new Map();
  for (const c of candidates) {
    const count = perDoc.get(c.uri) ?? 0;
    if (count >= opts.maxPerDoc) continue;
    perDoc.set(c.uri, count + 1);
    picked.push(c);
    if (picked.length >= opts.topk) break;
  }
  if (opts.minLexical > 0 && picked.length > 0 && picked[0].lexical < opts.minLexical) {
    return []; // 明确弃权：最优章节也几乎没有查询词面支撑
  }
  return picked.map((c, index) => ({ ...c, rank: index + 1 }));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const queries = readQueries(opts.queries);
  const outPath = opts.out ?? path.join(EVAL_DIR, 'runs', 'gateway-no-graph', `${localDate()}-${gitShortCommit()}.jsonl`);
  mkdirSync(path.dirname(outPath), { recursive: true });
  console.error(`gateway no-graph: ${queries.length} queries, find limit=${opts.limit}, topk=${opts.topk}`);
  const lines = [];
  let degraded = 0;
  for (const [i, query] of queries.entries()) {
    const started = performance.now();
    try {
      const resources = await find(opts, query.question);
      const results = rankSections(query.question, resources, opts).map((r) => ({
        kind: 'kb', uri: r.uri, heading: r.heading, rank: r.rank, score: r.score, lexical: r.lexical,
      }));
      lines.push(JSON.stringify({
        id: query.id, granularity: 'section', results,
        latency_ms: Math.round(performance.now() - started), tokens: 0, source_calls: 1, degraded: false,
      }));
      console.error(`[${i + 1}/${queries.length}] ${query.id} ok ${results.length} sections ${Math.round(performance.now() - started)}ms`);
    } catch (error) {
      degraded += 1;
      lines.push(JSON.stringify({
        id: query.id, granularity: 'section', results: [],
        latency_ms: Math.round(performance.now() - started), tokens: 0, source_calls: 1,
        degraded: true, error: String(error?.message ?? error).slice(0, 300),
      }));
      console.error(`[${i + 1}/${queries.length}] ${query.id} DEGRADED ${String(error?.message ?? error).slice(0, 120)}`);
    }
  }
  writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  console.error(`wrote ${lines.length} lines -> ${outPath} (degraded=${degraded})`);
}

await main();
