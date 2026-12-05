#!/usr/bin/env node
/**
 * 输入证据可见性（只读、不联网）：参考关键点的 2-gram token 在 section 前 N 字内的覆盖率。
 *
 * 默认口径（M1.1b Task 3）：取 `queries.m1.jsonl` 中 10 条多跳题（negative=false 且有
 * expected/acceptable）的标签 section（`expected` + `acceptable` 的 `(uri, heading)`），
 * 对每个 `answer_points` 参考点，逐个标签 section 用前 N 字计算覆盖率，取标签间最大值；
 * 覆盖率 ≥ `--threshold`（默认 0.6）记为“可见”。
 *
 * 可选 `--run <run.jsonl>`：改用该 run 每条的 `results` 候选 section 作为池（复现
 * M1.1b 设计评审曲线时配合 `--threshold 0.45`；见 README「输入证据可见性」）。
 *
 * 用法：
 *   node eval/kb-qa/scripts/answer-visible.mjs --home <SYNAPTEX_HOME> \
 *     --limit 900,1200,1800,2400,3000 [--out reports/<name>.md] [--json <path>]
 *
 * 输出：--out 写 markdown（省略则打印 stdout）；JSON 写到 --json 指定路径；未指定时
 * --out 为 .md → 同名 .json，其他后缀 → `<out>.json`（不会覆盖 markdown 报告）。
 *
 * 只读：以 `readOnly: true` 打开 `index.db`，只 SELECT sections 表。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVAL_DIR = path.resolve(HERE, '..');
const DEFAULT_QUERIES = path.join(EVAL_DIR, 'queries.m1.jsonl');
const DEFAULT_LIMIT = 900;
const DEFAULT_THRESHOLD = 0.6;

// 词面口径与 src/kb/section.ts tokenize + src/answer/citation-check.ts contentTokens 保持一致，
// 这样“可见性”与 citation 启发式 support 口径可对照。
const WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });
const CJK_CHAR = /[\u4e00-\u9fff]/;
const SEGMENT_WORD = /[\u4e00-\u9fffA-Za-z0-9_]/;
const ASCII_TOKEN = /[A-Za-z0-9_]{2,}/g;
const PURE_NUMBER = /^\d+(?:\.\d+)?$/;

/** 中文高频功能词/泛化词与英文 stopwords；与 citation-check.ts STOPWORDS 一致。 */
const STOPWORDS = new Set([
  // 设计文档列出的中文高频 2-gram / 词
  '的是', '了这', '我们', '可以', '需要', '进行', '使用', '一个', '这个', '以及',
  '如果', '因为', '所以', '但是', '并且', '或者', '不是', '没有', '就是', '还是',
  '已经', '之后', '之前', '时候', '问题', '方法', '内容', '部分', '情况',
  // 常见功能词/指代/连接词
  '是的', '这些', '那些', '这种', '那种', '一种', '一些', '什么', '怎么', '如何',
  '哪些', '哪个', '哪里', '是否', '不能', '不会', '不要', '只是', '还有', '而且',
  '然而', '不过', '虽然', '只有', '除了', '等等', '方面', '过程', '方式', '相关',
  '主要', '一般', '通常', '目前', '后续', '具体', '实际', '最终', '同时', '其中',
  '根据', '按照', '由于', '因此', '然后', '对于', '关于', '通过', '能够', '应该',
  '可能', '必须',
  // English stopwords
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'is', 'of', 'to', 'in', 'on',
  'by', 'as', 'or', 'be', 'an', 'a', 'it', 'its', 'was', 'were', 'has', 'have', 'had',
  'not', 'but', 'if', 'then', 'than', 'so', 'we', 'you', 'they', 'their', 'our', 'your',
  'can', 'will', 'would', 'should', 'could', 'may', 'might', 'must', 'do', 'does', 'did',
  'use', 'used', 'using', 'which', 'when', 'where', 'who', 'what', 'how', 'all', 'any',
  'some', 'more', 'most', 'such', 'also', 'into', 'over', 'under', 'between', 'about',
  'after', 'before', 'during', 'while', 'both', 'each', 'other', 'these', 'those', 'there',
  'here', 'only', 'just', 'very', 'much', 'many', 'one', 'two', 'no', 'yes', 'them', 'his',
  'her', 'he', 'she', 'been', 'being',
]);

/** CJK 连续段切 bigram；再叠加 Segmenter 词与 ASCII token，全部小写。 */
function tokenize(text) {
  const tokens = new Set();
  const source = String(text ?? '');
  let run = '';
  const flush = () => {
    if (!run) return;
    if (run.length === 1) tokens.add(run);
    else for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
    run = '';
  };
  for (const ch of source) {
    if (CJK_CHAR.test(ch)) {
      run += ch;
      continue;
    }
    flush();
  }
  flush();
  for (const segment of WORD_SEGMENTER.segment(source)) {
    const word = segment.segment.trim().toLowerCase();
    if (word.length >= 2 && SEGMENT_WORD.test(word)) tokens.add(word);
  }
  for (const match of source.matchAll(ASCII_TOKEN)) tokens.add(match[0].toLowerCase());
  return tokens;
}

/** 参考点侧 token：去掉停用词与纯数字，只保留内容词（同 citation-check contentTokens）。 */
function contentTokens(text) {
  const tokens = new Set();
  for (const token of tokenize(text)) {
    if (token.length < 2) continue;
    if (STOPWORDS.has(token)) continue;
    if (PURE_NUMBER.test(token)) continue;
    tokens.add(token);
  }
  return tokens;
}

function tokenCoverage(queryTokens, targetTokens) {
  if (queryTokens.size === 0) return 0;
  let hit = 0;
  for (const token of queryTokens) if (targetTokens.has(token)) hit += 1;
  return hit / queryTokens.size;
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseLimitValues(raw) {
  const limits = [];
  for (const part of String(raw ?? '').split(',')) {
    const text = part.trim();
    if (!text) continue;
    if (!/^[1-9]\d*$/.test(text)) throw new Error(`非法 --limit: ${text}（应为正整数）`);
    const value = Number.parseInt(text, 10);
    if (!limits.includes(value)) limits.push(value);
  }
  return limits;
}

function parseArgs(argv) {
  const opts = {
    queries: DEFAULT_QUERIES,
    home: process.env.SYNAPTEX_HOME ? path.resolve(process.env.SYNAPTEX_HOME) : null,
    limits: [DEFAULT_LIMIT],
    out: null,
    json: null,
    jsonAuto: false,
    threshold: DEFAULT_THRESHOLD,
    run: null,
  };
  let limitSeen = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    // --json 既可单独作开关（自动取 --out 同名 .json），也可显式给路径。
    if (arg === '--json') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        opts.json = path.resolve(next);
        i += 1;
      } else {
        opts.jsonAuto = true;
      }
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`);
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (eq === -1) { value = argv[i + 1]; i += 1; }
    if (name === 'queries') opts.queries = path.resolve(value);
    else if (name === 'home') opts.home = path.resolve(value);
    else if (name === 'out') opts.out = path.resolve(value);
    else if (name === 'run') opts.run = path.resolve(value);
    else if (name === 'limit') {
      if (!limitSeen) {
        opts.limits = [];
        limitSeen = true;
      }
      opts.limits.push(...parseLimitValues(value));
    } else if (name === 'threshold') {
      opts.threshold = Number(value);
    } else if (name === 'json') {
      opts.json = path.resolve(value);
    } else throw new Error(`未知参数: --${name}`);
  }
  if (!opts.home) throw new Error('必须传 --home 或设置环境变量 SYNAPTEX_HOME');
  if (opts.limits.length === 0) opts.limits = [DEFAULT_LIMIT];
  if (!Number.isFinite(opts.threshold) || opts.threshold < 0 || opts.threshold > 1) {
    throw new Error(`非法 --threshold: ${opts.threshold}（应在 0~1）`);
  }
  if (opts.out === null && opts.json === null && opts.jsonAuto) {
    opts.json = path.resolve('answer-visible.json');
  }
  opts.dbPath = path.join(opts.home, 'index.db');
  if (!existsSync(opts.dbPath)) throw new Error(`index.db 不存在: ${opts.dbPath}`);
  return opts;
}

/** run 行里的候选 section（section 粒度结果）；未知结构按空候选处理。 */
function candidateRefs(row) {
  const refs = [];
  const seen = new Set();
  for (const item of Array.isArray(row?.results) ? row.results : []) {
    if (item?.kind !== 'kb' || !item.uri || !item.heading) continue;
    const key = `${item.uri}\u0000${item.heading}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ uri: item.uri, heading: item.heading, kind: 'candidate' });
  }
  return refs;
}

/** 标签 section（expected 优先于 acceptable）；同一 query 内按 uri+heading 去重。 */
function labelRefs(query) {
  const refs = [];
  const seen = new Set();
  for (const kind of ['expected', 'acceptable']) {
    for (const item of Array.isArray(query[kind]) ? query[kind] : []) {
      if (!item?.uri || !item?.heading) continue;
      const key = `${item.uri}\u0000${item.heading}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ uri: item.uri, heading: item.heading, kind });
    }
  }
  return refs;
}

function isMultiHop(query) {
  if (query.negative === true) return false;
  if (!Array.isArray(query.answer_points) || query.answer_points.length === 0) return false;
  return labelRefs(query).length > 0;
}

function formatRef(ref) {
  return `${ref.uri}#${ref.heading}`;
}

function buildMarkdown(opts, summary, details) {
  const poolText = opts.run
    ? `run 候选（\`${opts.run}\`）`
    : '标签（`expected` + `acceptable` 的 `(uri, heading)`）';
  const lines = [
    '# 输入证据可见性（参考点 2-gram 覆盖）',
    '',
    `- 查询集：\`${opts.queries}\``,
    `- index.db：\`${opts.dbPath}\``,
    `- section 池：${poolText}`,
    `- 可见阈值：参考点 token 覆盖率 ≥ ${opts.threshold}`,
    '- 2-gram 口径：CJK 连续段 bigram + `Intl.Segmenter(\'zh\')` 词 + ASCII token，参考点侧过滤停用词/纯数字（同 `src/kb/section.ts` tokenize 与 `src/answer/citation-check.ts` contentTokens）',
    `- 多跳 queries：${summary.queries}；参考点总数：${summary.totalPoints}`,
    '',
    '## 可见性曲线',
    '',
    '| sectionTextLimit | 可见参考点 | 总数 | 可见率 |',
    '| ---: | ---: | ---: | ---: |',
  ];
  for (const item of summary.curve) {
    const rate = item.rate === null ? '—' : item.rate.toFixed(3);
    lines.push(`| ${item.limit} | ${item.visible} | ${item.total} | ${rate} |`);
  }
  if (summary.missing.count > 0) {
    lines.push('', '## 缺失 section', '', `共 ${summary.missing.count} 个 section 在 index.db 中找不到（按不可见处理）：`, '');
    for (const key of summary.missing.keys) lines.push(`- ${key}`);
  }
  for (const block of details) {
    lines.push('', `## 每 query 明细（sectionTextLimit = ${block.limit}）`, '');
    lines.push('| id | type | 可见 | 总数 | 可见率 | 未覆盖参考点序号 |');
    lines.push('| :--- | :--- | ---: | ---: | ---: | :--- |');
    for (const row of block.queries) {
      const uncovered = row.points.filter((point) => !point.covered).map((point) => point.index);
      lines.push(`| ${row.id} | ${row.type ?? '—'} | ${row.visible} | ${row.total} | ${row.rate ?? '—'} | ${uncovered.length ? uncovered.join(', ') : '—'} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const queries = readFileSync(opts.queries, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse)
    .filter(isMultiHop);
  if (queries.length === 0) throw new Error(`查询集里没有可评的多跳题: ${opts.queries}`);
  const runById = new Map();
  if (opts.run) {
    const rows = readFileSync(opts.run, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
    for (const row of rows) if (row?.id) runById.set(row.id, row);
  }

  const db = new DatabaseSync(opts.dbPath, { readOnly: true });
  const sectionStmt = db.prepare('SELECT text FROM sections WHERE uri = ? AND heading = ?');
  const sectionCache = new Map();
  const missing = new Set();
  const loadSection = (ref) => {
    const key = `${ref.uri}\u0000${ref.heading}`;
    if (sectionCache.has(key)) return sectionCache.get(key);
    const row = sectionStmt.get(ref.uri, ref.heading);
    const value = row && typeof row.text === 'string' ? row.text : null;
    if (value === null) missing.add(formatRef(ref));
    sectionCache.set(key, value);
    return value;
  };
  const tokenCache = new Map();

  // 每个 query 的 section 池只解析一次；缺失 section 记为不可见。
  const prepared = queries.map((query) => {
    const refs = (opts.run ? candidateRefs(runById.get(query.id)) : labelRefs(query))
      .map((ref) => ({ ...ref, text: loadSection(ref) }))
      .filter((ref) => ref.text !== null);
    return { query, refs, points: query.answer_points.map((point) => ({ text: point, tokens: contentTokens(point) })) };
  });
  db.close();

  const totalPoints = prepared.reduce((sum, item) => sum + item.points.length, 0);
  const curve = [];
  const details = [];
  for (const limit of opts.limits) {
    const tokensFor = (ref) => {
      const key = `${limit}\u0000${ref.uri}\u0000${ref.heading}`;
      let tokens = tokenCache.get(key);
      if (!tokens) {
        tokens = tokenize(ref.text.slice(0, limit));
        tokenCache.set(key, tokens);
      }
      return tokens;
    };
    const queryRows = [];
    for (const item of prepared) {
      const pointRows = item.points.map((point, index) => {
        let best = 0;
        let bestRef = null;
        for (const ref of item.refs) {
          const coverage = tokenCoverage(point.tokens, tokensFor(ref));
          if (coverage > best) {
            best = coverage;
            bestRef = ref;
          }
        }
        return {
          index: index + 1,
          covered: best >= opts.threshold,
          coverage: round(best),
          section: bestRef ? formatRef(bestRef) : null,
        };
      });
      const visible = pointRows.filter((point) => point.covered).length;
      queryRows.push({
        id: item.query.id,
        type: item.query.type ?? null,
        visible,
        total: pointRows.length,
        rate: pointRows.length ? round(visible / pointRows.length) : null,
        points: pointRows,
        sections: item.refs.map(formatRef),
      });
    }
    const visible = queryRows.reduce((sum, row) => sum + row.visible, 0);
    curve.push({ limit, visible, total: totalPoints, rate: totalPoints ? round(visible / totalPoints) : null });
    details.push({ limit, queries: queryRows });
    console.error(`[answer-visible] limit=${limit} visible=${visible}/${totalPoints}`);
  }

  const summary = {
    queries: prepared.length,
    totalPoints,
    threshold: opts.threshold,
    pool: opts.run ? 'candidates' : 'labels',
    curve,
    missing: { count: missing.size, keys: [...missing].sort() },
  };
  const report = buildMarkdown(opts, summary, details);
  const jsonText = `${JSON.stringify({ summary, args: { queries: opts.queries, home: opts.home, run: opts.run, threshold: opts.threshold, limits: opts.limits }, details }, null, 2)}\n`;
  // JSON 路径：显式 --json 优先；否则 --out 为 .md 时写同名 .json，其他后缀写 <out>.json，
  // 避免把 markdown 报告覆盖成 JSON（对齐 score.mjs 的 --out/--json 分离做法）。
  let jsonPath = opts.json;
  if (!jsonPath && opts.out) {
    jsonPath = /\.md$/i.test(opts.out) ? opts.out.replace(/\.md$/i, '.json') : `${opts.out}.json`;
  }
  if (jsonPath && opts.out && path.resolve(jsonPath) === path.resolve(opts.out)) {
    throw new Error(`--json 不能指向与 --out 相同的路径: ${jsonPath}`);
  }
  if (opts.out) {
    writeFileSync(opts.out, report, 'utf8');
    console.log(`wrote ${opts.out}`);
  } else {
    process.stdout.write(report);
  }
  if (jsonPath) {
    writeFileSync(jsonPath, jsonText, 'utf8');
    console.log(`wrote ${jsonPath}`);
  }
  console.log(JSON.stringify(summary));
}

main();
