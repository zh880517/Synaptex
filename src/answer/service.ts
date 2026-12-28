import { DEFAULT_ANSWER } from './defaults.js';
import { lookup, pointer, requestContext } from '../kb/pointer.js';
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
  SearchResponse,
  SectionStore,
  WorkspaceAnswerInput,
  WorkspaceAnswerResult,
  WorkspaceAnswerRunner,
} from '../types.js';
import { distillAnswer, type AnswerSection } from './distill.js';
import type { Answerer } from './types.js';
import type { CitationVerifier } from './citation-verifier.js';
import { drainWithTimeout } from '../settings/drain.js';
import { WorkspaceInputError } from '../workspace/store.js';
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
  /** 是否调用 DSH 生成回答；关闭时直接返回知识库命中内容。 */
  useDsh?: boolean;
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
  /** workspace 分支 runner（独立于旧 fast/deep 逻辑）；缺省时 `answerWorkspace` 抛错。 */
  workspaceAnswer?: WorkspaceAnswerRunner;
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
  private readonly useDsh: boolean;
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
  private readonly workspaceAnswer: WorkspaceAnswerRunner | undefined;
  /** 在途答案计数（`waitIdle` 用；热应用 dispose 前等在途请求）。 */
  private inFlight = 0;
  /** 每个在途请求的"完成信号"（永不 reject，避免 unhandledRejection）。 */
  private readonly pending = new Set<Promise<void>>();

  constructor(options: AnswerServiceOptions) {
    this.gateway = options.gateway;
    this.sections = options.sections;
    this.fastAnswerer = options.fastAnswerer;
    this.deepAnswerer = options.deepAnswerer;
    this.useDsh = options.useDsh ?? DEFAULT_ANSWER.useDsh;
    this.verifier = options.verifier;
    this.mode = options.mode ?? DEFAULT_ANSWER.mode;
    this.candidateTopK = options.candidateTopK ?? DEFAULT_ANSWER.candidateTopK;
    this.citationCheck = options.citationCheck ?? DEFAULT_ANSWER.citationCheck;
    this.citationMinSupport = normalizeSupport(options.citationMinSupport, DEFAULT_CITATION_MIN_SUPPORT);
    this.citationKeepSupport = normalizeSupport(options.citationKeepSupport, DEFAULT_CITATION_KEEP_SUPPORT);
    this.answerability = options.answerability ?? DEFAULT_ANSWER.answerability;
    this.answerabilityMinLexical = options.answerabilityMinLexical ?? DEFAULT_ANSWERABILITY_MIN_LEXICAL;
    this.answerabilityMinScore = options.answerabilityMinScore ?? DEFAULT_ANSWERABILITY_MIN_SCORE;
    this.logSink = options.log ?? ((message) => { process.stderr.write(`[answer] ${message}\n`); });
    this.workspaceAnswer = options.workspaceAnswer;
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
    return await this.trackInFlight(() => this.run(query, topK, modeOverride, context));
  }

  private async trackInFlight<T>(task: () => Promise<T>): Promise<T> {
    let release = (): void => undefined;
    const signal = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.inFlight += 1;
    this.pending.add(signal);
    try {
      return await task();
    } finally {
      this.inFlight -= 1;
      this.pending.delete(signal);
      release();
    }
  }

  /**
   * workspace 分支入口（plan §7.1）：校验 workspace → 组映射 → KB 检索（有组时，绕过 answerability）
   * → CodeGraph 检测/新鲜度检查 → 统一带工具 DSH 流程 → 纯文本答案或 KB 回退信号。
   * 同样登记在途计数（`waitIdle` 覆盖）。
   */
  async answerWorkspace(request: WorkspaceAnswerInput): Promise<WorkspaceAnswerResult> {
    return await this.trackInFlight(() => {
      const runner = this.workspaceAnswer;
      if (runner === undefined) throw new WorkspaceInputError('workspace 流程未装配');
      return runner.answerWorkspace(request);
    });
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
    if (this.gateway.sectionsFor) context = requestContext(context);
    const response = await this.gateway.search(query, topK ?? this.candidateTopK, context);
    const meta = responseMeta(response);
    // 检索故障保持 degraded 语义，不能被“弃权”掩盖。
    if (response.degraded) {
      return {
        query,
        answer: emptyAnswer(),
        results: response.results,
        latencyMs: response.latencyMs,
        degraded: true,
        ...(response.error ? { error: response.error } : {}),
        ...meta,
      };
    }
    // 部分 source 失败（partial + error）不改变 degraded/abstain 语义，但故障信息必须带出去：
    // 否则调用方会把“某 source 故障导致覆盖面缩小/结果为空”误读为“KB 没有内容”。
    const partialError = response.partial === true && response.error ? response.error : undefined;
    if (!this.useDsh && response.results.length > 0) {
      const reader = this.gateway.sectionsFor?.(context) ?? this.sections;
      const candidates = this.collectSections(response.results, reader);
      const answer = directKnowledgeAnswer(query, candidates, response.results);
      return this.result(query, answer, response.results, started, 'fast', partialError, meta);
    }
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
          ...meta,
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
        ...meta,
      };
    }
    const reader = this.gateway.sectionsFor?.(context) ?? this.sections;
    const candidates = this.collectSections(response.results, reader);
    const requested = modeOverride ?? this.mode;
    const errors: string[] = [];
    let fastAnswer: AnswerDigest | undefined;

    // auto/fast 都先跑 fast；auto 只有在 fast 低置信时才进 deep。
    if (requested !== 'deep') {
      try {
        const raw = await this.fastAnswerer.answer(query, candidates, context);
        const checked = await this.applyCitationCheck(this.validate(raw, reader), reader);
        if (checked.points.length > 0) fastAnswer = checked;
        if (requested === 'fast') {
          if (fastAnswer) return this.result(query, fastAnswer, response.results, started, 'fast', partialError, meta);
          errors.push('fast answer had no supported citations');
        } else if (fastAnswer && isConfident(fastAnswer, response.results)) {
          return this.result(query, fastAnswer, response.results, started, 'fast', partialError, meta);
        }
      } catch (error) {
        errors.push(`fast failed: ${errorMessage(error)}`);
      }
    }

    if (requested !== 'fast') {
      try {
        const raw = await this.deepAnswerer.answer(query, [], context);
        const checked = await this.applyCitationCheck(this.validate(raw, reader), reader);
        if (checked.points.length > 0) {
          return this.result(query, checked, response.results, started, 'deep', partialError, meta);
        }
        errors.push('deep answer had no supported citations');
      } catch (error) {
        errors.push(`deep failed: ${errorMessage(error)}`);
      }
    }

    if (fastAnswer) {
      return this.result(query, fastAnswer, response.results, started, 'fast', partialError, meta);
    }

    // 最后降级：从已取 section 做抽取式答案，至少给 Agent 可用内容。
    // collectSections 会用 snippet 兜底 index 缺失的候选，这类候选没有 store 正文：
    // 先剔除以避免抽取出的 citation 指向不存在的 section，也不让它们占用抽取名额。
    const extractable = candidates.filter((section) => this.citationExists(`${section.uri}#${section.heading}`, reader));
    if (extractable.length !== candidates.length) {
      this.log(`extractive fallback candidates=${extractable.length}/${candidates.length}`);
    }
    // 兜底结构校验：仍按 store 过滤并重算 digest，全部被过滤时返回空答案（保持 degraded）。
    const extracted = this.validate(distillAnswer(query, extractable), reader);
    return {
      ...this.result(query, extracted, response.results, started, 'fast', undefined, meta),
      degraded: true,
      error: errors.join('; ').slice(0, 300),
    };
  }

  private async applyCitationCheck(answer: AnswerDigest, reader: SectionStore): Promise<AnswerDigest> {
    const checked = answer.points.length;
    if (this.citationCheck === 'off' || checked === 0) return answer;

    if (this.citationCheck === 'heuristic') {
      const filtered = filterSupportedPoints(
        answer,
        (citation) => this.sectionFor(citation, reader),
        { minSupport: this.citationMinSupport },
      );
      this.logCheck('heuristic', checked, filtered.dropped);
      return filtered.answer;
    }

    const high: AnswerPoint[] = [];
    const middle: AnswerPoint[] = [];
    for (const point of answer.points) {
      const support = checkPointSupport(point, this.pointSections(point, reader), {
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
      const verified = await this.verifier.verify(subset, reader);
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

  private sectionFor(citation: string, reader: SectionStore): KbSection | null {
    const reference = parseCitation(citation);
    if (!reference) return null;
    return lookup(reader, reference.uri, reference.heading) ?? null;
  }

  private pointSections(point: AnswerPoint, reader: SectionStore): KbSection[] {
    const sections: KbSection[] = [];
    for (const citation of point.citations) {
      const section = this.sectionFor(citation, reader);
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

  private collectSections(results: readonly SearchHit[], reader: SectionStore): AnswerSection[] {
    const candidates: AnswerSection[] = [];
    for (const result of results) {
      const section = lookup(reader, result.uri, pointer(result));
      if (section) candidates.push({ uri: result.uri, heading: pointer(result), text: section.text });
      else if (result.snippet) candidates.push({ uri: result.uri, heading: pointer(result), text: result.snippet });
    }
    return candidates;
  }

  /** 丢弃 citation 指向不存在 section 的答案点，避免引用幻觉。 */
  private validate(answer: AnswerDigest, reader: SectionStore): AnswerDigest {
    const points = answer.points.filter((point) => point.citations.every((citation) => this.citationExists(citation, reader)));
    if (points.length === answer.points.length) return answer;
    return this.digestOf(points);
  }

  private citationExists(citation: string, reader: SectionStore): boolean {
    return this.sectionFor(citation, reader) !== null;
  }

  private result(
    query: string,
    answer: AnswerDigest,
    results: SearchHit[],
    started: number,
    mode: AnswerMode,
    error?: string,
    meta?: { partial?: boolean; sources?: string[] },
  ): AnswerResult {
    return {
      query,
      answer,
      results,
      latencyMs: Math.round(performance.now() - started),
      degraded: false,
      mode,
      ...(error ? { error } : {}),
      ...(meta?.partial === true ? { partial: true } : {}),
      ...(meta?.sources === undefined ? {} : { sources: meta.sources }),
    };
  }
}

function responseMeta(response: SearchResponse): { partial?: boolean; sources?: string[] } {
  return {
    ...(response.partial === true ? { partial: true } : {}),
    ...(response.sources === undefined ? {} : { sources: response.sources }),
  };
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

/** DSH 关闭时保留检索证据，直接返回章节中的命中句或检索片段。 */
function directKnowledgeAnswer(
  query: string,
  candidates: readonly AnswerSection[],
  results: readonly SearchHit[],
): AnswerDigest {
  const distilled = distillAnswer(query, candidates);
  if (distilled.points.length > 0) return distilled;
  const points: AnswerPoint[] = [];
  let chars = 0;
  for (const result of results) {
    const text = result.snippet.trim();
    if (text === '' || points.length >= 5 || chars + text.length > 600) continue;
    const citation = `${result.uri}#${result.heading}`;
    points.push({ text, citations: [citation] });
    chars += text.length;
  }
  return points.length === 0
    ? emptyAnswer()
    : { points, citations: [...new Set(points.flatMap(point => point.citations))], chars, tokensEstimate: Math.ceil(chars / 2) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
