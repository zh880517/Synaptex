import { DEFAULT_ANSWER } from './defaults.js';
import { tokenCoverage, tokenize } from '../kb/section.js';
import type { AnswerDigest, AnswerPoint, KbSection } from '../types.js';

/**
 * citation 启发式校验（无 LLM）：
 * - token 覆盖率（停用词过滤）作为 support score；
 * - 文件/反引号代码锚点必须出现在 section 原文；
 * - 数字锚点缺失只降权（中文可能写成汉字数字），不直接判死；
 * - 多 citation 取最高分，任一支持即支持。
 */
export type CitationSupportReason = 'missing-section' | 'low-coverage' | 'anchor-missing' | 'number-mismatch';

export interface CitationSupport {
  supported: boolean;
  /** 0..1；数字锚点缺失时乘 0.5。 */
  score: number;
  reason?: CitationSupportReason;
}

export interface CitationCheckOptions {
  /** 覆盖率下限；缺省 0.45。 */
  minSupport?: number;
}

export interface FilterSupportedResult {
  answer: AnswerDigest;
  checked: number;
  dropped: number;
}

/** 默认启发式覆盖率下限（见 M1.1 Task A 校准）。 */
export const DEFAULT_CITATION_MIN_SUPPORT = DEFAULT_ANSWER.citationMinSupport;
/** strict 模式“直接保留、不调 verifier”的覆盖率下限。 */
export const DEFAULT_CITATION_KEEP_SUPPORT = DEFAULT_ANSWER.citationKeepSupport;
/** 数字锚点缺失的降权系数。 */
const NUMBER_MISMATCH_PENALTY = 0.5;

/** 中文高频功能词/泛化词与英文 stopwords；过滤后只留内容词。 */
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

const FILE_EXTENSIONS = 'cs|js|ts|mjs|py|lua|md|json|xml|prefab|asset';
const FILE_ANCHOR_PATTERN = new RegExp(
  `[A-Za-z0-9_./-]+\\.(?:${FILE_EXTENSIONS})(?::\\d+(?:-\\d+)?)?`,
  'g',
);
const FILE_ANCHOR_ONLY = new RegExp(`^[A-Za-z0-9_./-]+\\.(?:${FILE_EXTENSIONS})(?::\\d+(?:-\\d+)?)?$`);
const CODE_SPAN_PATTERN = /`([^`\n]+)`/g;
/** 反引号里纯中文视为强调而非代码锚点。 */
const CODEISH = /[A-Za-z0-9_]/;
/** 数字锚点：跳过 CL3248538 / F_R0201 这类标识符内的数字。 */
const NUMBER_PATTERN = /(?<![A-Za-z0-9_./])(\d+(?:\.\d+)?)(?![A-Za-z0-9_])/g;
const DIGIT_BOUNDARY = /[\d.]/;
/** 纯数字 token 由数字锚点规则单独处理，避免重复计权。 */
const PURE_NUMBER = /^\d+(?:\.\d+)?$/;

/**
 * 校验单个答案点是否被 citations 指向的 section 支持。
 * 多个 citation 取 score 最高者；任一 citation 支持即视为支持。
 */
export function checkPointSupport(
  point: { text: string; citations: readonly string[] },
  sections: readonly KbSection[],
  options: CitationCheckOptions = {},
): CitationSupport {
  const minSupport = normalizeMinSupport(options.minSupport);
  let best: CitationSupport | undefined;
  let bestSupported: CitationSupport | undefined;
  for (const citation of point.citations) {
    const reference = parseCitation(citation);
    if (!reference) continue;
    const section = sections.find((item) => item.uri === reference.uri && item.heading === reference.heading);
    if (!section) continue;
    const result = evaluate(point.text, section, minSupport);
    if (!best || result.score > best.score) best = result;
    if (result.supported && (!bestSupported || result.score > bestSupported.score)) bestSupported = result;
  }
  if (bestSupported) return bestSupported;
  return best ?? { supported: false, score: 0, reason: 'missing-section' };
}

/**
 * 过滤 AnswerDigest 中启发式不支持的答案点，并重算 citations/chars/tokensEstimate。
 * 全部点都支持时返回原对象，便于上层保持对象标识。
 */
export function filterSupportedPoints(
  answer: AnswerDigest,
  resolver: (citation: string) => KbSection | null,
  options: CitationCheckOptions = {},
): FilterSupportedResult {
  const checked = answer.points.length;
  const points: AnswerPoint[] = [];
  for (const point of answer.points) {
    const sections: KbSection[] = [];
    for (const citation of point.citations) {
      const section = resolver(citation);
      if (section) sections.push(section);
    }
    if (checkPointSupport(point, sections, options).supported) points.push(point);
  }
  const dropped = checked - points.length;
  if (dropped === 0) return { answer, checked, dropped };
  return { answer: digestFromPoints(points), checked, dropped };
}

/** 解析 `uri#heading`；非法引用返回 null。 */
export function parseCitation(citation: string): { uri: string; heading: string } | null {
  const hash = citation.indexOf('#');
  if (hash <= 0 || hash === citation.length - 1) return null;
  return { uri: citation.slice(0, hash), heading: citation.slice(hash + 1) };
}

function evaluate(text: string, section: KbSection, minSupport: number): CitationSupport {
  const anchorsOk = anchorsPresent(text, section.text);
  const numbersOk = numbersPresent(text, section.text);
  const pointTokens = contentTokens(text);
  if (pointTokens.size === 0) {
    // 短句/纯停用词点：没有可比的词面信号，避免误杀；数字锚点仍按降权规则处理。
    if (!anchorsOk) return { supported: false, score: 0, reason: 'anchor-missing' };
    if (!numbersOk) {
      const score = NUMBER_MISMATCH_PENALTY;
      return { supported: score >= minSupport, score, reason: 'number-mismatch' };
    }
    return { supported: true, score: 1 };
  }
  const coverage = tokenCoverage(pointTokens, tokenize(section.text));
  const score = numbersOk ? coverage : coverage * NUMBER_MISMATCH_PENALTY;
  if (!anchorsOk) return { supported: false, score, reason: 'anchor-missing' };
  if (score >= minSupport) {
    return numbersOk
      ? { supported: true, score }
      : { supported: true, score, reason: 'number-mismatch' };
  }
  return { supported: false, score, reason: numbersOk ? 'low-coverage' : 'number-mismatch' };
}

function contentTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const token of tokenize(text)) {
    if (token.length < 2) continue;
    if (STOPWORDS.has(token)) continue;
    if (PURE_NUMBER.test(token)) continue;
    tokens.add(token);
  }
  return tokens;
}

/** point 中的文件锚点（去行号）与反引号代码片段；全部小写。 */
function extractAnchors(text: string): string[] {
  const anchors = new Set<string>();
  for (const match of text.matchAll(FILE_ANCHOR_PATTERN)) {
    const anchor = normalizeAnchor(match[0]);
    if (anchor) anchors.add(anchor);
  }
  for (const match of text.matchAll(CODE_SPAN_PATTERN)) {
    const code = (match[1] ?? '').trim();
    if (!code || !CODEISH.test(code)) continue;
    const anchor = normalizeAnchor(code);
    if (anchor) anchors.add(anchor);
  }
  return [...anchors];
}

function normalizeAnchor(raw: string): string {
  const trimmed = raw.trim().replace(/^\.\//, '');
  const withoutLine = FILE_ANCHOR_ONLY.test(trimmed) ? trimmed.replace(/:\d+(?:-\d+)?$/, '') : trimmed;
  return withoutLine.toLowerCase();
}

function anchorsPresent(text: string, sectionText: string): boolean {
  const haystack = sectionText.toLowerCase();
  for (const anchor of extractAnchors(text)) {
    if (!haystack.includes(anchor)) return false;
  }
  return true;
}

/** 长度 ≥2 的连续数字或小数；标识符内数字（CL3248538、F_R0201）不算。 */
function extractNumbers(text: string): string[] {
  const numbers = new Set<string>();
  for (const match of text.matchAll(NUMBER_PATTERN)) {
    const value = match[1];
    if (!value) continue;
    const digits = value.replace(/\./g, '');
    if (!value.includes('.') && digits.length < 2) continue;
    numbers.add(value);
  }
  return [...numbers];
}

function numbersPresent(text: string, sectionText: string): boolean {
  for (const number of extractNumbers(text)) {
    if (!containsNumber(sectionText, number)) return false;
  }
  return true;
}

function containsNumber(haystack: string, value: string): boolean {
  let index = haystack.indexOf(value);
  while (index >= 0) {
    const before = index > 0 ? haystack[index - 1] ?? '' : '';
    const after = haystack[index + value.length] ?? '';
    if (!DIGIT_BOUNDARY.test(before) && !DIGIT_BOUNDARY.test(after)) return true;
    index = haystack.indexOf(value, index + 1);
  }
  return false;
}

function normalizeMinSupport(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CITATION_MIN_SUPPORT;
  return Math.min(1, Math.max(0, value));
}

function digestFromPoints(points: readonly AnswerPoint[]): AnswerDigest {
  const citations = [...new Set(points.flatMap((point) => point.citations))];
  const chars = points.reduce((sum, point) => sum + point.text.length, 0);
  return { points: [...points], citations, chars, tokensEstimate: Math.ceil(chars / 2) };
}
