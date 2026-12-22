import { DEFAULT_ANSWER } from './defaults.js';
import type { SearchHit } from '../types.js';

/** 默认 top1 lexical 下限：低于该值视为检索结果与问题词面不相关。 */
export const DEFAULT_ANSWERABILITY_MIN_LEXICAL = DEFAULT_ANSWER.answerabilityMinLexical;
/** 默认 top1 score 下限：低于该值视为综合排序不足以支撑回答。 */
export const DEFAULT_ANSWERABILITY_MIN_SCORE = DEFAULT_ANSWER.answerabilityMinScore;

export type AnswerabilityReason = 'no-results' | 'low-lexical' | 'low-score';

export interface AnswerabilityOptions {
  /** top1 lexical 下限；缺省 0.045。 */
  minLexical?: number;
  /** top1 score 下限；缺省 0.355。 */
  minScore?: number;
}

export interface AnswerabilityAssessment {
  answerable: boolean;
  /** 不可回答的原因；可回答时为 undefined。 */
  reason?: AnswerabilityReason;
  /** top1 的 lexical（空结果时为 0）。 */
  bestLexical: number;
  /** top1 的 score（空结果时为 0）。 */
  bestScore: number;
}

/**
 * 通用 answerability 门禁：只看 gateway 返回的 top1（rank 1，即 results[0]）。
 *
 * 判定规则（命中任一即弃权）：
 * - 空结果 → `no-results`；
 * - top1.lexical < minLexical → `low-lexical`；
 * - top1.score < minScore → `low-score`。
 *
 * 阈值取严格小于，恰好等于下限视为可回答，避免边界样本被误杀。
 */
export function assessAnswerability(
  results: readonly SearchHit[],
  options: AnswerabilityOptions = {},
): AnswerabilityAssessment {
  const top = results[0];
  if (!top) {
    return { answerable: false, reason: 'no-results', bestLexical: 0, bestScore: 0 };
  }

  const bestLexical = top.lexical;
  const bestScore = top.score;
  const minLexical = options.minLexical ?? DEFAULT_ANSWERABILITY_MIN_LEXICAL;
  const minScore = options.minScore ?? DEFAULT_ANSWERABILITY_MIN_SCORE;

  if (bestLexical < minLexical) {
    return { answerable: false, reason: 'low-lexical', bestLexical, bestScore };
  }
  if (bestScore < minScore) {
    return { answerable: false, reason: 'low-score', bestLexical, bestScore };
  }
  return { answerable: true, bestLexical, bestScore };
}
