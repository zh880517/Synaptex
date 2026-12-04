import type { AnswerMode, AnswerResult, AnswerRunner, GatewayRunner, SectionStore } from '../types.js';
import type { AnswerDigest, SearchHit } from '../types.js';
import { distillAnswer, type AnswerSection } from './distill.js';
import type { Answerer } from './types.js';
import type { CitationVerifier } from './citation-verifier.js';

export interface AnswerServiceOptions {
  gateway: GatewayRunner;
  sections: SectionStore;
  fastAnswerer: Answerer;
  deepAnswerer: Answerer;
  verifier?: CitationVerifier;
  mode?: AnswerMode;
  candidateTopK?: number;
}

/**
 * 产品级最小答案：
 * - fast：只给 top-K sections，DSH 直接合成；
 * - deep：DSH 自己调 knowledge_search/knowledge_expand；
 * - auto：简单问题 fast，复杂/低分区问题 deep。
 * deep 失败或超时会降级到 fast，再降级到抽取式答案。
 */
export class AnswerService implements AnswerRunner {
  private readonly gateway: GatewayRunner;
  private readonly sections: SectionStore;
  private readonly fastAnswerer: Answerer;
  private readonly deepAnswerer: Answerer;
  private readonly verifier: CitationVerifier | undefined;
  private readonly mode: AnswerMode;
  private readonly candidateTopK: number;

  constructor(options: AnswerServiceOptions) {
    this.gateway = options.gateway;
    this.sections = options.sections;
    this.fastAnswerer = options.fastAnswerer;
    this.deepAnswerer = options.deepAnswerer;
    this.verifier = options.verifier;
    this.mode = options.mode ?? 'auto';
    this.candidateTopK = options.candidateTopK ?? 15;
  }

  async answer(query: string, topK?: number, modeOverride?: AnswerMode): Promise<AnswerResult> {
    const started = performance.now();
    const response = await this.gateway.search(query, topK ?? this.candidateTopK);
    if (response.degraded || response.results.length === 0) {
      return {
        query,
        answer: emptyAnswer(),
        results: response.results,
        latencyMs: response.latencyMs,
        degraded: response.degraded,
        ...(response.error ? { error: response.error } : {}),
      };
    }
    const candidates = this.collectSections(response.results);
    const requested = modeOverride ?? this.mode;
    const errors: string[] = [];
    let fastAnswer: AnswerDigest | undefined;

    // auto/fast 都先跑 fast；auto 只有在 fast 低置信时才进 deep。
    if (requested !== 'deep') {
      try {
        const raw = await this.fastAnswerer.answer(query, candidates);
        const validated = this.validate(raw);
        const verified = validated.points.length > 0 ? await this.verify(validated) : validated;
        if (verified.points.length > 0) fastAnswer = verified;
        if (requested === 'fast') {
          if (fastAnswer) return this.result(query, fastAnswer, response.results, started, 'fast');
          errors.push('fast answer had no valid citations');
        } else if (fastAnswer && isConfident(fastAnswer, response.results)) {
          return this.result(query, fastAnswer, response.results, started, 'fast');
        }
      } catch (error) {
        errors.push(`fast failed: ${errorMessage(error)}`);
      }
    }

    if (requested !== 'fast') {
      try {
        const raw = await this.deepAnswerer.answer(query, []);
        const validated = this.validate(raw);
        const verified = validated.points.length > 0 ? await this.verify(validated) : validated;
        if (verified.points.length > 0) {
          return this.result(query, verified, response.results, started, 'deep');
        }
        errors.push('deep answer had no valid citations');
      } catch (error) {
        errors.push(`deep failed: ${errorMessage(error)}`);
      }
    }

    if (fastAnswer) {
      return this.result(query, fastAnswer, response.results, started, 'fast');
    }

    // 最后降级：从已取 section 做抽取式答案，至少给 Agent 可用内容。
    const extracted = distillAnswer(query, candidates);
    return {
      ...this.result(query, extracted, response.results, started, 'fast'),
      degraded: true,
      error: errors.join('; ').slice(0, 300),
    };
  }

  private async verify(answer: AnswerDigest): Promise<AnswerDigest> {
    if (!this.verifier) return answer;
    try {
      return await this.verifier.verify(answer, this.sections);
    } catch {
      // 校验器故障不误删答案。
      return answer;
    }
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([
      this.fastAnswerer.dispose?.(),
      this.deepAnswerer.dispose?.(),
    ]);
  }

  private collectSections(results: readonly SearchHit[]): AnswerSection[] {
    const candidates: AnswerSection[] = [];
    for (const result of results) {
      const section = this.sections.getSections(result.uri)?.find((item) => item.heading === result.heading);
      if (section) candidates.push({ uri: result.uri, heading: result.heading, text: section.text });
      else if (result.snippet) candidates.push({ uri: result.uri, heading: result.heading, text: result.snippet });
    }
    return candidates;
  }

  /** 丢弃 citation 指向不存在 section 的答案点，避免引用幻觉。 */
  private validate(answer: AnswerDigest): AnswerDigest {
    const points = answer.points.filter((point) => point.citations.every((citation) => this.citationExists(citation)));
    if (points.length === answer.points.length) return answer;
    const citations = [...new Set(points.flatMap((point) => point.citations))];
    const chars = points.reduce((sum, point) => sum + point.text.length, 0);
    return { points, citations, chars, tokensEstimate: Math.ceil(chars / 2) };
  }

  private citationExists(citation: string): boolean {
    const hash = citation.indexOf('#');
    if (hash <= 0) return false;
    const uri = citation.slice(0, hash);
    const heading = citation.slice(hash + 1);
    return this.sections.getSections(uri)?.some((section) => section.heading === heading) === true;
  }

  private result(
    query: string,
    answer: AnswerDigest,
    results: SearchHit[],
    started: number,
    mode: AnswerMode,
  ): AnswerResult {
    return {
      query,
      answer,
      results,
      latencyMs: Math.round(performance.now() - started),
      degraded: false,
      mode,
    };
  }
}

function isConfident(answer: AnswerDigest, results: readonly SearchHit[]): boolean {
  if (answer.points.length < 2) return false;
  if (answer.chars < 50) return false;
  const topScore = results[0]?.score ?? 0;
  return topScore >= 0.35;
}

function emptyAnswer(): AnswerDigest {
  return { points: [], citations: [], chars: 0, tokensEstimate: 0 };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
