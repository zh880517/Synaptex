import type { AnswerDigest } from '../types.js';
import type { AnswerSection } from './distill.js';

export interface ParseAnswerOptions {
  /** 最多保留的关键点数；缺省 5。 */
  maxPoints?: number;
  /** 单条关键点的字符上限；缺省 240。 */
  maxPointChars?: number;
  /**
   * 全部关键点的总字符预算；通用缺省 600（不随 AnswerConfig.maxAnswerChars 变，
   * 由调用方按配置显式传入，如 DshAnswerer 传 900）。
   */
  maxTotalChars?: number;
}

const MAX_POINTS = 5;
const MAX_POINT_CHARS = 240;
const MAX_TOTAL_CHARS = 600;

/** 解析 LLM/DSH 返回的最小答案 JSON；非法内容抛错，空答案返回空 digest。 */
export function parseAnswerContent(
  content: string,
  sections: readonly AnswerSection[],
  options: ParseAnswerOptions = {},
): AnswerDigest {
  const maxPoints = normalizeLimit(options.maxPoints, MAX_POINTS);
  const maxPointChars = normalizeLimit(options.maxPointChars, MAX_POINT_CHARS);
  const maxTotalChars = normalizeLimit(options.maxTotalChars, MAX_TOTAL_CHARS);
  const clean = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const parsed = JSON.parse(clean) as { answerable?: unknown; points?: unknown };
  if (parsed.answerable === false) return emptyAnswer();
  const points: AnswerDigest['points'] = [];
  let totalChars = 0;
  for (const raw of Array.isArray(parsed.points) ? parsed.points : []) {
    if (points.length >= maxPoints) break;
    if (typeof raw !== 'object' || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!text) continue;
    const remaining = maxTotalChars - totalChars;
    if (remaining <= 0) break;
    // 单点先按 maxPointChars 截断；总预算不足时最后一点按剩余预算截断，而不是整条跳过。
    const clipped = text.slice(0, Math.min(maxPointChars, remaining));
    if (!clipped) continue;
    const citations = (Array.isArray(item.citations) ? item.citations : [])
      .flatMap((citation) => {
        if (typeof citation !== 'string') return [normalizeCitation(citation, sections)];
        return citation.split(/\s*[,，、;；]\s*/).map((part) => normalizeCitation(part, sections));
      })
      .filter((citation): citation is string => typeof citation === 'string');
    if (citations.length === 0) continue;
    points.push({ text: clipped, citations });
    totalChars += clipped.length;
  }
  if (points.length === 0) return emptyAnswer();
  const citations = [...new Set(points.flatMap((point) => point.citations))];
  const chars = points.reduce((sum, point) => sum + point.text.length, 0);
  return { points, citations, chars, tokensEstimate: Math.ceil(chars / 2) };
}

export function emptyAnswer(): AnswerDigest {
  return { points: [], citations: [], chars: 0, tokensEstimate: 0 };
}

/** 预算参数归一：非有限值用缺省；负数/小数收敛为 0 起的整数。 */
function normalizeLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

/**
 * 支持两种 citation：
 * - `S1`..`Sn`：引用初始传入的 sections；
 * - `viking://...#heading`：引用 DSH 工具返回的任意 section（最终答案需带原文指针）。
 */
function normalizeCitation(raw: unknown, sections: readonly AnswerSection[]): string | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  const sid = /^S(\d+)$/i.exec(text);
  if (sid) {
    const index = Number.parseInt(sid[1] ?? '', 10);
    if (!Number.isInteger(index) || index < 1 || index > sections.length) return null;
    return `${sections[index - 1]!.uri}#${sections[index - 1]!.heading}`;
  }
  if (text.includes('#') && text.length >= 4) return text;
  return null;
}
