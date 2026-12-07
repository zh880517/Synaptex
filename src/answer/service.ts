import type {
  AnswerDigest,
  AnswerMode,
  AnswerPoint,
  AnswerResult,
  AnswerRunner,
  AnswerabilityMode,
  CitationCheckMode,
  GatewayRunner,
  KbSection,
  SearchContext,
  SearchHit,
  SectionStore,
} from '../types.js';
import { distillAnswer, type AnswerSection } from './distill.js';
import type { Answerer } from './types.js';
import type { CitationVerifier } from './citation-verifier.js';
import { drainWithTimeout } from '../settings/drain.js';
import {
  DEFAULT_ANSWERABILITY_MIN_LEXICAL,
  DEFAULT_ANSWERABILITY_MIN_SCORE,
  assessAnswerability,
} from './answerability.js';
import {
  DEFAULT_CITATION_KEEP_SUPPORT,
  DEFAULT_CITATION_MIN_SUPPORT,
  checkPointSupport,
  filterSupportedPoints,
  parseCitation,
} from './citation-check.js';

export interface AnswerServiceOptions {
  gateway: GatewayRunner;
  sections: SectionStore;
  fastAnswerer: Answerer;
  deepAnswerer: Answerer;
  verifier?: CitationVerifier;
  mode?: AnswerMode;
  candidateTopK?: number;
  /** citation 校验档位；缺省 heuristic。 */
  citationCheck?: CitationCheckMode;
  /** 启发式覆盖率下限；缺省 0.45。 */
  citationMinSupport?: number;
  /** strict 直接保留、不调 verifier 的覆盖率下限；缺省 0.8。 */
  citationKeepSupport?: number;
  /** answerability 门禁档位；缺省 heuristic。 */
  answerability?: AnswerabilityMode;
  /** top1 lexical 下限；缺省 0.045。 */
  answerabilityMinLexical?: number;
  /** top1 score 下限；缺省 0.355。 */
  answerabilityMinScore?: number;
  /** 日志 sink（不含 `[answer]` 前缀）；缺省写入 stderr。 */
  log?: (message: string) => void;
}

/**
 * 产品级最小答案：
 * - fast：只给 top-K sections，DSH 直接合成；
 * - deep：DSH 自己调 knowledge_search/knowledge_expand；
 * - auto：简单问题 fast，复杂/低分区问题 deep。
 * deep 失败或超时会降级到 fast，再降级到抽取式答案。
 * answerability 门禁在检索后、生成答案前：top1 词面/分数过低直接弃权（不算 degraded）。
 * citation 校验在结构校验之后：off 原样；heuristic 纯启发式；strict 三档分流。
 */
export class AnswerService implements AnswerRunner {
  private readonly gateway: GatewayRunner;
  private readonly sections: SectionStore;
  private readonly fastAnswerer: Answerer;
  private readonly deepAnswerer: Answerer;
  private readonly verifier: CitationVerifier | undefined;
  private readonly mode: AnswerMode;
  private readonly candidateTopK: number;
  private readonly citationCheck: CitationCheckMode;
  private readonly citationMinSupport: number;
  private readonly citationKeepSupport: number;
  private readonly answerability: AnswerabilityMode;
  private readonly answerabilityMinLexical: number;
  private readonly answerabilityMinScore: number;
  private readonly logSink: (message: string) => void;
  /** 在途答案计数（`waitIdle` 用；热应用 dispose 前等在途请求）。 */
  private inFlight = 0;
  /** 每个在途请求的"完成信号"（永不 reject，避免 unhandledRejection）。 */
  private readonly pending = new Set<Promise<void>>();

  constructor(options: AnswerServiceOptions) {
    this.gateway = options.gateway;
    this.sections = options.sections;
    this.fastAnswerer = options.fastAnswerer;
    this.deepAnswerer = options.deepAnswerer;
    this.verifier = options.verifier;
    this.mode = options.mode ?? 'auto';
    this.candidateTopK = options.candidateTopK ?? 15;
    this.citationCheck = options.citationCheck ?? 'heuristic';
    this.citationMinSupport = normalizeSupport(options.citationMinSupport, DEFAULT_CITATION_MIN_SUPPORT);
    this.citationKeepSupport = normalizeSupport(options.citationKeepSupport, DEFAULT_CITATION_KEEP_SUPPORT);
    this.answerability = options.answerability ?? 'heuristic';
    this.answerabilityMinLexical = options.answerabilityMinLexical ?? DEFAULT_ANSWERABILITY_MIN_LEXICAL;
    this.answerabilityMinScore = options.answerabilityMinScore ?? DEFAULT_ANSWERABILITY_MIN_SCORE;
    this.logSink = options.log ?? ((message) => { process.stderr.write(`[answer] ${message}\n`); });
  }

  /**
   * 产品入口：登记在途请求后转给 `run()`，保证热应用 dispose 前能等到它们结束。
   * 语义（返回值/降级/degraded）与 T1 完全一致。
   */
  async answer(
    query: string,
    topK?: number,
    modeOverride?: AnswerMode,
    context?: SearchContext,
  ): Promise<AnswerResult> {
    let release = (): void => undefined;
    const signal = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.inFlight += 1;
    this.pending.add(signal);
    try {
      return await this.run(query, topK, modeOverride, context);
    } finally {
      this.inFlight -= 1;
      this.pending.delete(signal);
      release();
    }
  }

  /**
   * 等待所有在途答案结束（热应用 dispose 旧件之前调用）；超时**不取消**底层工作，
   * 只返回 `drained:false`（由调用方记录日志）。
   */
  async waitIdle(timeoutMs = 5_000): Promise<{ drained: boolean; inFlight: number }> {
    const result = await drainWithTimeout(async () => {
      // 循环等待：等待期间可能又有新请求进来。
      while (this.pending.size > 0) await Promise.all([...this.pending]);
    }, {
      timeoutMs,
      onTimeout: (elapsedMs) => {
        this.log(`waitIdle timeout after ${elapsedMs}ms inFlight=${this.inFlight}`);
      },
    });
    return { drained: result.completed, inFlight: this.inFlight };
  }

  private async run(
    query: string,
    topK?: number,
    modeOverride?: AnswerMode,
    context?: SearchContext,
  ): Promise<AnswerResult> {
    const started = performance.now();
    const response = await this.gateway.search(query, topK ?? this.candidateTopK, context);
    // 检索故障保持 degraded 语义，不能被“弃权”掩盖。
    if (response.degraded) {
      return {
        query,
        answer: emptyAnswer(),
        results: response.results,
        latencyMs: response.latencyMs,
        degraded: true,
        ...(response.error ? { error: response.error } : {}),
      };
    }
    // 部分 source 失败（partial + error）不改变 degraded/abstain 语义，但故障信息必须带出去：
    // 否则调用方会把“某 source 故障导致覆盖面缩小/结果为空”误读为“KB 没有内容”。
    const partialError = response.partial === true && response.error ? response.error : undefined;
    // answerability 门禁：检索后、fast/deep 之前；正确弃权不算 degraded。
    if (this.answerability !== 'off') {
      const assessment = assessAnswerability(response.results, {
        minLexical: this.answerabilityMinLexical,
        minScore: this.answerabilityMinScore,
      });
      if (!assessment.answerable) {
        this.log(
          `abstained reason=${assessment.reason} bestLexical=${assessment.bestLexical} bestScore=${assessment.bestScore}`,
        );
        return {
          query,
          answer: emptyAnswer(),
          results: response.results,
          latencyMs: response.latencyMs,
          degraded: false,
          mode: 'fast',
          abstain: assessment.reason,
          ...(partialError ? { error: partialError } : {}),
        };
      }
    }
    if (response.results.length === 0) {
      return {
        query,
        answer: emptyAnswer(),
        results: response.results,
        latencyMs: response.latencyMs,
        degraded: false,
        ...(partialError ? { error: partialError } : {}),
      };
    }
    const candidates = this.collectSections(response.results);
    const requested = modeOverride ?? this.mode;
    const errors: string[] = [];
    let fastAnswer: AnswerDigest | undefined;

    // auto/fast 都先跑 fast；auto 只有在 fast 低置信时才进 deep。
    if (requested !== 'deep') {
      try {
        const raw = await this.fastAnswerer.answer(query, candidates, context);
        const checked = await this.applyCitationCheck(this.validate(raw));
        if (checked.points.length > 0) fastAnswer = checked;
        if (requested === 'fast') {
          if (fastAnswer) return this.result(query, fastAnswer, response.results, started, 'fast', partialError);
          errors.push('fast answer had no supported citations');
        } else if (fastAnswer && isConfident(fastAnswer, response.results)) {
          return this.result(query, fastAnswer, response.results, started, 'fast', partialError);
        }
      } catch (error) {
        errors.push(`fast failed: ${errorMessage(error)}`);
      }
    }

    if (requested !== 'fast') {
      try {
        const raw = await this.deepAnswerer.answer(query, [], context);
        const checked = await this.applyCitationCheck(this.validate(raw));
        if (checked.points.length > 0) {
          return this.result(query, checked, response.results, started, 'deep', partialError);
        }
        errors.push('deep answer had no supported citations');
      } catch (error) {
        errors.push(`deep failed: ${errorMessage(error)}`);
      }
    }

    if (fastAnswer) {
      return this.result(query, fastAnswer, response.results, started, 'fast', partialError);
    }

    // 最后降级：从已取 section 做抽取式答案，至少给 Agent 可用内容。
    // collectSections 会用 snippet 兜底 index 缺失的候选，这类候选没有 store 正文：
    // 先剔除以避免抽取出的 citation 指向不存在的 section，也不让它们占用抽取名额。
    const extractable = candidates.filter((section) => this.citationExists(`${section.uri}#${section.heading}`));
    if (extractable.length !== candidates.length) {
      this.log(`extractive fallback candidates=${extractable.length}/${candidates.length}`);
    }
    // 兜底结构校验：仍按 store 过滤并重算 digest，全部被过滤时返回空答案（保持 degraded）。
    const extracted = this.validate(distillAnswer(query, extractable));
    return {
      ...this.result(query, extracted, response.results, started, 'fast'),
      degraded: true,
      error: errors.join('; ').slice(0, 300),
    };
  }

  /**
   * citation 校验：
   * - heuristic：丢弃启发式不支持的点；
   * - strict：启发式三档分流——低分丢、高分直接留、中间区间交 verifier；
   *   verifier 未注入/失败时回退启发式结果（不误删）。
   */
  private async applyCitationCheck(answer: AnswerDigest): Promise<AnswerDigest> {
    const checked = answer.points.length;
    if (this.citationCheck === 'off' || checked === 0) return answer;

    if (this.citationCheck === 'heuristic') {
      const filtered = filterSupportedPoints(
        answer,
        (citation) => this.sectionFor(citation),
        { minSupport: this.citationMinSupport },
      );
      this.logCheck('heuristic', checked, filtered.dropped);
      return filtered.answer;
    }

    const high: AnswerPoint[] = [];
    const middle: AnswerPoint[] = [];
    for (const point of answer.points) {
      const support = checkPointSupport(point, this.pointSections(point), {
        minSupport: this.citationMinSupport,
      });
      if (!support.supported) continue;
      // 数字锚点不一致的点即使覆盖率达标也交给 verifier 复核。
      if (support.score >= this.citationKeepSupport && support.reason !== 'number-mismatch') high.push(point);
      else middle.push(point);
    }

    if (!this.verifier) {
      const kept = new Set<AnswerPoint>([...high, ...middle]);
      this.log(
        `citation check mode=strict checked=${checked} dropped=${checked - kept.size} verifier=0ms fallback=heuristic reason=no-verifier`,
      );
      return this.selectPoints(answer, kept);
    }
    if (middle.length === 0) {
      const kept = new Set<AnswerPoint>(high);
      this.log(`citation check mode=strict checked=${checked} dropped=${checked - kept.size} verifier=0ms keptHigh=${high.length}`);
      return this.selectPoints(answer, kept);
    }

    const started = performance.now();
    let verifiedMiddle = new Set<AnswerPoint>();
    let verifyFailed = false;
    try {
      const subset = this.digestOf(middle);
      const verified = await this.verifier.verify(subset, this.sections);
      // 不依赖 verifier 返回同一 point 引用：按 text+citations 键映射回原始点
      // （verifier 可能返回克隆/反序列化后的对象，引用过滤会静默丢点）。
      verifiedMiddle = new Set(this.matchVerified(middle, verified.points));
    } catch {
      // verifier 故障不误删：回退启发式结果。
      verifiedMiddle = new Set(middle);
      verifyFailed = true;
    }
    const verifierMs = Math.round(performance.now() - started);
    const kept = new Set<AnswerPoint>([...high, ...verifiedMiddle]);
    this.log(
      `citation check mode=strict checked=${checked} dropped=${checked - kept.size} verifier=${verifierMs}ms keptHigh=${high.length} verified=${middle.length}`
      + (verifyFailed ? ' fallback=heuristic reason=verify-failed' : ''),
    );
    return this.selectPoints(answer, kept);
  }

  /**
   * 把 verifier 返回的点映射回 middle 里的原始点。
   * 用 `text + citations` 作为键（同键点时按出现顺序依次消费），不依赖对象引用同一性。
   */
  private matchVerified(middle: readonly AnswerPoint[], verified: readonly AnswerPoint[]): AnswerPoint[] {
    const queues = new Map<string, AnswerPoint[]>();
    for (const point of middle) {
      const key = supportKey(point);
      const queue = queues.get(key);
      if (queue) queue.push(point);
      else queues.set(key, [point]);
    }
    const accepted: AnswerPoint[] = [];
    for (const point of verified) {
      const original = queues.get(supportKey(point))?.shift();
      if (original) accepted.push(original);
    }
    return accepted;
  }

  private logCheck(mode: CitationCheckMode, checked: number, dropped: number): void {
    this.log(`citation check mode=${mode} checked=${checked} dropped=${dropped}`);
  }

  private log(message: string): void {
    this.logSink(message);
  }

  private sectionFor(citation: string): KbSection | null {
    const reference = parseCitation(citation);
    if (!reference) return null;
    return this.sections.getSections(reference.uri)?.find((section) => section.heading === reference.heading) ?? null;
  }

  private pointSections(point: AnswerPoint): KbSection[] {
    const sections: KbSection[] = [];
    for (const citation of point.citations) {
      const section = this.sectionFor(citation);
      if (section) sections.push(section);
    }
    return sections;
  }

  private digestOf(points: readonly AnswerPoint[]): AnswerDigest {
    const citations = [...new Set(points.flatMap((point) => point.citations))];
    const chars = points.reduce((sum, point) => sum + point.text.length, 0);
    return { points: [...points], citations, chars, tokensEstimate: Math.ceil(chars / 2) };
  }

  private selectPoints(answer: AnswerDigest, keep: ReadonlySet<AnswerPoint>): AnswerDigest {
    const points = answer.points.filter((point) => keep.has(point));
    if (points.length === answer.points.length) return answer;
    return this.digestOf(points);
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
    return this.digestOf(points);
  }

  private citationExists(citation: string): boolean {
    return this.sectionFor(citation) !== null;
  }

  private result(
    query: string,
    answer: AnswerDigest,
    results: SearchHit[],
    started: number,
    mode: AnswerMode,
    error?: string,
  ): AnswerResult {
    return {
      query,
      answer,
      results,
      latencyMs: Math.round(performance.now() - started),
      degraded: false,
      mode,
      ...(error ? { error } : {}),
    };
  }
}

function normalizeSupport(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/** strict 子集合并键：verifier 返回克隆点时仍能映射回原始点。 */
function supportKey(point: AnswerPoint): string {
  return `${point.text}\u0000${point.citations.join('\u0000')}`;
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
