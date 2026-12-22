import { lookup } from '../kb/pointer.js';
import type { AnswerDigest, SectionStore } from '../types.js';

export interface CitationVerifierOptions {
  baseUrl: string;
  model: string;
  /**
   * 静态 key（兼容旧测试/旧调用点）。生产路径用 `apiKeyProvider` 惰性取 key：
   * `clearKey()` 之后不必重建 AnswerService，verifier 立即拿到 `undefined` 并跳过请求（I-2）。
   */
  apiKey?: string;
  /**
   * 惰性 key 提供者（优先于 `apiKey`）。返回 `undefined`/空白 = 当前无 key：
   * **不发请求**、原样返回答案（不因校验器不可用误删答案，也绝不把已清除的旧 key 发出去）。
   */
  apiKeyProvider?: () => string | undefined;
  /**
   * 思考强度（spec §4.4：请求体带 `model` 与（显式时）`reasoning_effort`）。
   * `undefined`/`'auto'`/`'off'` 时不发送该字段。
   */
  reasoningEffort?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const SECTION_TEXT_LIMIT = 1600;
const BATCH_CHAR_LIMIT = 12_000;

const SYSTEM_PROMPT = `你是 citation 校验器。给你若干条“结论 + 引用 section 原文”。
只输出 JSON：{"supported":[支持结论的编号数组]}。
判定：只有 section 原文明确支持该结论才算 supported；部分相关、推断、跨 section 合并、section 未提及，都不算。
相同编号可有多条引用，只要其中一条独立支持该结论就返回该编号。`;

/**
 * 用一次 LLM 调用批量校验 answer points 是否被 citation 原文直接支持。
 * 校验失败时保留原答案（不因校验器故障误删）。
 */
export class CitationVerifier {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string | undefined;
  private readonly apiKeyProvider: (() => string | undefined) | undefined;
  private readonly reasoningEffort: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: CitationVerifierOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.apiKeyProvider = options.apiKeyProvider;
    // 'auto'/'off' 都不发 reasoning_effort（'off' 的语义就是"不发送 reasoning 参数"）。
    this.reasoningEffort = options.reasoningEffort === undefined
      || options.reasoningEffort === 'auto'
      || options.reasoningEffort === 'off'
      ? undefined
      : options.reasoningEffort;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** 解析当前 key：provider 优先（惰性），否则静态值。 */
  private resolveApiKey(): string | undefined {
    const key = this.apiKeyProvider === undefined ? this.apiKey : this.apiKeyProvider();
    const trimmed = key?.trim();
    return trimmed === undefined || trimmed === '' ? undefined : trimmed;
  }

  async verify(answer: AnswerDigest, sections: SectionStore): Promise<AnswerDigest> {
    if (answer.points.length === 0) return answer;
    // I-2：无 key 时不发请求（clearKey 后旧 key 必须立即失效）。
    const apiKey = this.resolveApiKey();
    if (apiKey === undefined) return answer;
    const items: Array<{ index: number; point: string; citation: string; text: string }> = [];
    for (const [index, point] of answer.points.entries()) {
      for (const citation of [...new Set(point.citations)].sort()) {
        const hash = citation.indexOf('#');
        if (hash <= 0) continue;
        const section = lookup(sections, citation.slice(0, hash), citation.slice(hash + 1));
        if (!section) continue;
        items.push({ index: index + 1, point: point.text, citation, text: section.text.slice(0, SECTION_TEXT_LIMIT) });
      }
    }
    if (items.length === 0) return answer;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('citation verify timeout')), this.timeoutMs);
    timer.unref();
    const accepted = new Set<number>();
    try {
      let batch: typeof items = [];
      let chars = 0;
      for (const item of items) {
        const cost = item.text.length + item.citation.length + item.point.length + 64;
        if (cost > BATCH_CHAR_LIMIT) throw new Error('citation exceeds input budget');
        if (chars + cost > BATCH_CHAR_LIMIT) {
          await this.verifyBatch(batch, apiKey, controller.signal, accepted);
          batch = [];
          chars = 0;
        }
        batch.push(item);
        chars += cost;
      }
      await this.verifyBatch(batch, apiKey, controller.signal, accepted);
    } finally {
      clearTimeout(timer);
    }
    const points = answer.points.filter((_point, index) => accepted.has(index + 1));
    const citations = [...new Set(points.flatMap(point => point.citations))];
    const chars = points.reduce((sum, point) => sum + point.text.length, 0);
    return { points, citations, chars, tokensEstimate: Math.ceil(chars / 2) };
  }

  private async verifyBatch(
    items: Array<{ index: number; point: string; citation: string; text: string }>,
    apiKey: string, signal: AbortSignal, accepted: Set<number>,
  ): Promise<void> {
    signal.throwIfAborted();
    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          // 显式档位才带 reasoning_effort（spec §4.4）。
          ...(this.reasoningEffort === undefined ? {} : { reasoning_effort: this.reasoningEffort }),
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: items.map((item) => `[${item.index}] 结论：${item.point}\n引用：${item.citation}\n原文：\n${item.text}`).join('\n\n'),
            },
          ],
        }),
        signal,
      });
    const text = await response.text();
    if (!response.ok) throw new Error(`citation verify HTTP ${response.status}: ${text.slice(0, 200)}`);
    const payload = JSON.parse(text) as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('citation verifier 空 content');
    const parsed = JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) as { supported?: unknown };
    for (const index of Array.isArray(parsed.supported) ? parsed.supported : []) {
      if (items.some(item => item.index === Number(index))) accepted.add(Number(index));
    }
  }
}
