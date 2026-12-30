import type { GatewayConfig, KbDoc, KbSection, SearchHit, SourceScope } from '../types.js';

/**
 * KB section 层的词面处理与重排。
 *
 * 词面口径：CJK 连续段切 bigram ∪ Intl.Segmenter('zh') 的中文词 ∪ ASCII/下划线标识，
 * 统一小写。覆盖度 = 查询词被目标 token 集命中的比例。
 */

const WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });
const CJK_CHAR = /[\u4e00-\u9fff]/;
const SEGMENT_WORD = /[\u4e00-\u9fffA-Za-z0-9_]/;
const ASCII_TOKEN = /[A-Za-z0-9_]{2,}/g;

/** 标题覆盖在 lexical 里的权重（其余给正文覆盖）。 */
const HEADING_LEXICAL_SHARE = 0.75;
/** 正文参与词面统计的截断长度，避免超长 section 拖慢。 */
const BODY_TOKEN_LIMIT = 6000;
/** 存在性 gate 扫描 section 正文的截断长度。 */
const EXISTENCE_SCAN_LIMIT = 8000;
/** snippet 长度上限（字符）。 */
const SNIPPET_LIMIT = 200;
/** 存在性 gate 的兜底阈值（config.existenceCoverage 不可用时）。 */
const DEFAULT_EXISTENCE_COVERAGE = 0.8;
/** score/lexical 输出精度：消除浮点噪声，保证分数可复现。 */
const SCORE_PRECISION = 1e6;

/** 从 Markdown 原文读取文档级 H1，忽略代码围栏中的伪标题。 */
export function markdownTitle(content: string): string | undefined {
  let fence = '';
  for (const line of String(content ?? '').split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence || marker) {
      if (!fence) fence = marker![1]!;
      else if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = '';
      continue;
    }
    const heading = /^#\s+(.*)$/.exec(line);
    const title = heading?.[1]?.trim();
    if (title) return title;
  }
  return undefined;
}

/** CJK 连续段切 bigram；再叠加 Segmenter 词与 ASCII token，全部小写。 */
export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  const source = String(text ?? '');
  let run = '';
  const flush = (): void => {
    if (!run) return;
    if (run.length === 1) {
      tokens.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
    }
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
  for (const part of WORD_SEGMENTER.segment(source)) {
    const word = part.segment.trim();
    if (word.length >= 2 && SEGMENT_WORD.test(word)) tokens.add(word.toLowerCase());
  }
  for (const match of source.matchAll(ASCII_TOKEN)) {
    const word = match[0];
    if (word) tokens.add(word.toLowerCase());
  }
  return tokens;
}

/** 按 `##` / `###` 切 section；heading 精确取自原文（去掉 `#` 与首尾空白），不改写。 */
export function parseSections(uri: string, content: string): KbSection[] {
  const lines = String(content ?? '').split(/\r?\n/);
  const drafts: Array<{ heading: string; level: number; body: string[] }> = [];
  let title = '';
  let current: { heading: string; level: number; body: string[] } | null = null;
  const preface: string[] = [];
  let fence = '';
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence || marker) {
      (current?.body ?? preface).push(line);
      if (!fence) fence = marker![1]!;
      else if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = '';
      continue;
    }
    const h1 = /^#\s+(.*)$/.exec(line);
    if (h1) {
      title = (h1[1] ?? '').trim();
      continue;
    }
    const heading = /^(#{2,3})\s+(.*)$/.exec(line);
    if (heading) {
      if (current) drafts.push(current);
      current = { heading: (heading[2] ?? '').trim(), level: (heading[1] ?? '##').length, body: [] };
      continue;
    }
    (current?.body ?? preface).push(line);
  }
  if (current) drafts.push(current);
  if (drafts.length === 0) {
    // 没有 ##/### 的文档退化为单 section，用 H1 标题（或“全文”）作为 heading。
    return [{ uri, heading: title || '全文', level: 1, text: lines.join('\n') }];
  }
  if (preface.some(line => line.trim())) drafts.unshift({ heading: title || '前言', level: 1, body: preface });
  return drafts.map((draft) => ({
    uri,
    heading: draft.heading,
    level: draft.level,
    text: draft.body.join('\n'),
  }));
}

/** “KB 是否记录了 X” 类存在性问题。 */
const EXISTENCE_PATTERN = /是否(?:记录|支持|覆盖|包含|有)(?:了)?(.+)$/;

/** 存在性问题的通用停用词：问题框架词、泛化名词、指代词。 */
const EXISTENCE_STOP = new Set([
  '是否', '记录', '支持', '覆盖', '包含', '有', '了', '的', '与', '和', '及',
  '在', '中', '里', '内', '流程', '步骤', '方案', '算法', '配置', '参数', '表',
  '系统', '相关', '介绍', '说明', '文档', '知识库', 'kb', '什么', '哪些',
  '如何', '能', '可以', '会', '怎么', '一个', '这个', '那个',
]);

/** 是否为存在性问题（只有这类问题才走可回答性 gate）。 */
export function isExistenceQuestion(query: string): boolean {
  return EXISTENCE_PATTERN.test(String(query ?? ''));
}

/** 存在性问题的“主体”内容词：去掉问题框架词与通用停用词后的查询词。 */
export function existenceSubjectTokens(query: string): Set<string> {
  const match = EXISTENCE_PATTERN.exec(String(query ?? ''));
  if (!match) return new Set<string>();
  const raw = match[1];
  if (!raw) return new Set<string>();
  const subject = raw.replace(/[？?。].*$/, '').trim();
  const tokens = new Set<string>();
  for (const token of tokenize(subject)) {
    if (token.length >= 2 && !EXISTENCE_STOP.has(token)) tokens.add(token);
  }
  return tokens;
}

export function tokenCoverage(queryTokens: ReadonlySet<string>, targetTokens: ReadonlySet<string>): number {
  if (queryTokens.size === 0) return 0;
  let hit = 0;
  for (const token of queryTokens) {
    if (targetTokens.has(token)) hit += 1;
  }
  return hit / queryTokens.size;
}

function round(value: number): number {
  return Math.round(value * SCORE_PRECISION) / SCORE_PRECISION;
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function positiveInt(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function snippetOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > SNIPPET_LIMIT ? flat.slice(0, SNIPPET_LIMIT) : flat;
}

/** 存在性问题的可回答性：某个 section 覆盖问题主体内容词 ≥ threshold 才算“答得上来”。 */
function answerableByExistence(
  query: string,
  sections: readonly KbSection[],
  threshold: number,
): boolean {
  const subjectTokens = existenceSubjectTokens(query);
  if (subjectTokens.size === 0) return true;
  const gate = Number.isFinite(threshold)
    ? Math.min(1, Math.max(0, threshold))
    : DEFAULT_EXISTENCE_COVERAGE;
  for (const section of sections) {
    const sectionTokens = tokenize(
      `${section.heading}\n${section.text.slice(0, EXISTENCE_SCAN_LIMIT)}`,
    );
    if (tokenCoverage(subjectTokens, sectionTokens) >= gate) return true;
  }
  return false;
}

interface RankedSection {
  ordinal: number;
  rawScore: number;
  sectionId?: string;
  uri: string;
  heading: string;
  score: number;
  lexical: number;
  text: string;
  /** 多 source 检索时的归属；单 source 不产出，保持旧 JSON。 */
  source?: string;
  project?: string;
  scope?: SourceScope;
}

const OVERVIEW = /^(?:0[.、]?\s*)?(?:30\s*秒)?(?:概述|概览|摘要|简介|速览)/;

function hasMultipleParts(query: string): boolean {
  return /分别|各自|区别|流转|调用链|链路/.test(query) ||
    query.split(/[，,；;？?。]|以及|并且|同时|然后|接着|又要|又是|再由/).filter(s => s.trim().length >= 4).length > 1;
}

// 首轮只调整第 6～15 位，概述权重不修改对外分数。同分按文件和原文顺序排列。
function selectWorkspaceSeeds(candidates: RankedSection[], picked: RankedSection[], limit: number): RankedSection[] {
  const selected = picked.slice(0, 5);
  const kept = new Set(selected);
  const counts = new Map<string, number>();
  const key = (row: RankedSection) => JSON.stringify([row.source, row.uri]);
  for (const row of selected) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);

  const append = (row: RankedSection) => {
    const id = key(row);
    const count = counts.get(id) ?? 0;
    if (count >= 6 || kept.has(row)) return;
    counts.set(id, count + 1);
    selected.push(row);
    kept.add(row);
  };
  const tail = candidates.filter(row => !kept.has(row))
    .map(row => ({ row, score: row.rawScore * (OVERVIEW.test(row.heading) ? 0.65 : 1) }))
    .sort((a, b) => b.score - a.score || compareText(a.row.uri, b.row.uri) || a.row.ordinal - b.row.ordinal);
  for (const { row } of tail) {
    if (selected.length >= Math.min(15, limit)) break;
    append(row);
  }
  // 请求更多结果时沿用原候选的顺序补足，不能重复已选章节。
  for (const row of picked) {
    if (selected.length >= limit) break;
    append(row);
  }
  return selected;
}

/**
 * section 级重排：文档分 + 标题/正文词面覆盖 → 每篇文档限 maxPerDoc → 取 top-k。
 *
 * score = docWeight*docScore + lexWeight*lexical + headingBonus*hCov + bodyBonus*bCov，
 * lexical = 0.75*hCov + 0.25*bCov。存在性问题先过可回答性 gate，不达标直接弃权（空结果）。
 */
export function rankSections(
  query: string,
  docs: readonly KbDoc[],
  config: GatewayConfig,
  topK?: number,
  sectionResolver?: (uri: string, sourceId?: string) => readonly KbSection[] | null,
  sectionScores?: ReadonlyMap<string, ((uri: string, section: KbSection) => number | { fused: number } | null) | undefined>,
  workspaceSeeds = false,
): SearchHit[] {
  const queryTokens = tokenize(query);
  const sections: KbSection[] = [];
  const candidates: RankedSection[] = [];

  for (const doc of docs) {
    const uri = typeof doc.uri === 'string' ? doc.uri : '';
    if (!uri) continue;
    const content = typeof doc.content === 'string' ? doc.content : '';
    const docScore = typeof doc.score === 'number' && Number.isFinite(doc.score) ? doc.score : 0;
    const docSections = sectionResolver
      ? sectionResolver(uri, doc.sourceId) ?? (content ? parseSections(uri, content) : [])
      : parseSections(uri, content);
    const scorer = doc.sourceId ? sectionScores?.get(doc.sourceId) : undefined;
    for (const section of docSections) {
      const candidateScore = scorer ? scorer(uri, section) : docScore;
      if (candidateScore === null) continue;
      sections.push(section);
      const headingCoverage = tokenCoverage(queryTokens, tokenize(section.heading));
      const bodyCoverage = tokenCoverage(queryTokens, tokenize(section.text.slice(0, BODY_TOKEN_LIMIT)));
      const lexical = HEADING_LEXICAL_SHARE * headingCoverage
        + (1 - HEADING_LEXICAL_SHARE) * bodyCoverage;
      // 内嵌索引已融合章节词面和向量名次。保留 lexical 供回答门禁，避免重复加权标题。
      const score = typeof candidateScore === 'object' ? candidateScore.fused : config.docWeight * candidateScore
        + config.lexWeight * lexical
        + config.headingBonus * headingCoverage
        + config.bodyBonus * bodyCoverage;
      // global source 的最终 score 乘 sourceWeight（0.9≈10% 影响）；缺省 1 保持旧分数。
      const weight = typeof doc.sourceWeight === 'number' && Number.isFinite(doc.sourceWeight)
        ? doc.sourceWeight
        : 1;
      candidates.push({
        ordinal: candidates.length,
        rawScore: score * weight,
        uri,
        heading: section.heading,
        sectionId: section.sectionId,
        score: round(score * weight),
        lexical: round(lexical),
        text: section.text,
        ...(typeof doc.sourceId === 'string' && doc.sourceId !== '' ? { source: doc.sourceId } : {}),
        ...(typeof doc.project === 'string' ? { project: doc.project } : {}),
        ...(doc.scope !== undefined ? { scope: doc.scope } : {}),
      });
    }
  }

  // 只有存在性问题需要 gate：问题主体在全部 section 里都找不到支撑时明确弃权。
  if (isExistenceQuestion(query) && !answerableByExistence(query, sections, config.existenceCoverage)) {
    return [];
  }

  candidates.sort((a, b) => b.score - a.score || compareText(a.uri, b.uri) || compareText(a.heading, b.heading));

  const maxPerDoc = positiveInt(config.maxPerDoc, 1);
  const limit = positiveInt(topK ?? config.topK, positiveInt(config.topK, 5));
  const picked: RankedSection[] = [];
  const perDoc = new Map<string, number>();
  for (const candidate of candidates) {
    const key = JSON.stringify([candidate.source, candidate.uri]);
    const used = perDoc.get(key) ?? 0;
    if (used >= maxPerDoc) continue;
    perDoc.set(key, used + 1);
    picked.push(candidate);
    if (picked.length >= limit) break;
  }
  const best = picked[0];
  if (config.minLexical > 0 && best && best.lexical < config.minLexical) return [];

  // 自定义每篇配额优先。基线不足五条时不补入额外片段。
  const selected = workspaceSeeds && limit > 5 && maxPerDoc === 2 && picked.length >= 5 && hasMultipleParts(query)
    ? selectWorkspaceSeeds(candidates, picked, limit) : picked;
  return selected.map((candidate, index) => {
    const hit: SearchHit = {
      uri: candidate.uri,
      heading: candidate.heading,
      rank: index + 1,
      score: candidate.score,
      lexical: candidate.lexical,
      snippet: snippetOf(candidate.text),
    };
    // 归属字段只在候选带 source 时透传（Gateway 仅多 source 时 annotate）。
    if (candidate.sectionId) hit.sectionId = candidate.sectionId;
    if (candidate.source !== undefined) hit.source = candidate.source;
    if (candidate.project !== undefined) hit.project = candidate.project;
    if (candidate.scope !== undefined) hit.scope = candidate.scope;
    return hit;
  });
}
