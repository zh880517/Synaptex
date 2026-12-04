import { tokenCoverage, tokenize } from '../kb/section.js';
import type { AnswerDigest, AnswerPoint } from '../types.js';

export interface AnswerSection {
  uri: string;
  heading: string;
  text: string;
}

export interface DistillOptions {
  maxPoints?: number;
  maxChars?: number;
  maxPointChars?: number;
}

const DEFAULT_MAX_POINTS = 5;
const DEFAULT_MAX_CHARS = 600;
const DEFAULT_POINT_CHARS = 160;
const MIN_SENTENCE_CHARS = 6;
const MAX_SENTENCE_CHARS = 300;
const ANCHOR_PATTERN = /[A-Za-z0-9_./-]+\.(?:cs|js|ts|mjs|py|lua|md|json|xml|prefab|asset)(?::\d+(?:-\d+)?)?/g;

/**
 * 抽取式最小答案：从 top sections 里挑 1~5 个关键句，总长度默认 ≤600 字。
 * 不做生成式改写，避免引入未在 KB 出现的结论；每条保留 source 指针。
 */
export function distillAnswer(
  query: string,
  sections: readonly AnswerSection[],
  options: DistillOptions = {},
): AnswerDigest {
  const maxPoints = options.maxPoints ?? DEFAULT_MAX_POINTS;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const maxPointChars = options.maxPointChars ?? DEFAULT_POINT_CHARS;
  const queryTokens = tokenize(query);
  if (queryTokens.size === 0 || sections.length === 0) return emptyAnswer();

  const candidates: Array<{ text: string; score: number; citation: string; uri: string; tokens: Set<string> }> = [];
  for (const section of sections) {
    const headingCoverage = tokenCoverage(queryTokens, tokenize(section.heading));
    const citation = `${section.uri}#${section.heading}`;
    for (const sentence of splitSentences(section.text)) {
      const tokens = tokenize(sentence);
      const coverage = tokenCoverage(queryTokens, tokens);
      if (coverage <= 0) continue;
      const anchorBonus = hasAnchor(sentence) ? 0.08 : 0;
      const lengthPenalty = Math.min(0.2, sentence.length / 1500);
      const score = 0.68 * coverage + 0.18 * headingCoverage + anchorBonus - lengthPenalty;
      candidates.push({ text: sentence, score, citation, uri: section.uri, tokens });
    }
  }
  candidates.sort((a, b) => b.score - a.score);

  const points: AnswerPoint[] = [];
  const usedTokens: Array<Set<string>> = [];
  let chars = 0;
  for (const candidate of candidates) {
    if (points.length >= maxPoints) break;
    if (points.some((point) => point.citations[0] === candidate.citation) && points.filter((point) => point.citations[0] === candidate.citation).length >= 2) continue;
    if (usedTokens.some((tokens) => jaccard(tokens, candidate.tokens) >= 0.8)) continue;
    const text = truncate(candidate.text, maxPointChars);
    if (chars + text.length > maxChars) continue;
    points.push({ text, citations: [candidate.citation] });
    usedTokens.push(candidate.tokens);
    chars += text.length;
  }

  if (points.length === 0) return emptyAnswer();
  return {
    points,
    citations: [...new Set(points.flatMap((point) => point.citations))],
    chars,
    tokensEstimate: Math.ceil(chars / 2),
  };
}

function emptyAnswer(): AnswerDigest {
  return { points: [], citations: [], chars: 0, tokensEstimate: 0 };
}

function splitSentences(text: string): string[] {
  return String(text ?? '')
    .replace(/\r/g, '')
    .split(/\n+|(?<=[。！？!?；;])/)
    .map((line) => line.replace(/^[\s>*\-•\d.、|]+/, '').trim())
    .map((line) => line.replace(/[`*_]/g, '').trim())
    .filter((line) => line.length >= MIN_SENTENCE_CHARS && line.length <= MAX_SENTENCE_CHARS)
    .filter((line) => !/^\|?[-:| ]+\|?$/.test(line))
    .filter((line) => !/^#{1,6}\s/.test(line));
}

function hasAnchor(text: string): boolean {
  ANCHOR_PATTERN.lastIndex = 0;
  return ANCHOR_PATTERN.test(text);
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}
