import type { AnswerDigest, SectionStore } from '../types.js';

export interface CitationVerifierOptions {
  baseUrl: string;
  model: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const SECTION_TEXT_LIMIT = 1600;

const SYSTEM_PROMPT = `你是 citation 校验器。给你若干条“结论 + 引用 section 原文”。
只输出 JSON：{"supported":[支持结论的编号数组]}。
判定：只有 section 原文明确支持该结论才算 supported；部分相关、推断、跨 section 合并、section 未提及，都不算。
编号从 1 开始。`;

/**
 * 用一次 LLM 调用批量校验 answer points 是否被 citation 原文直接支持。
 * 校验失败时保留原答案（不因校验器故障误删）。
 */
export class CitationVerifier {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: CitationVerifierOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async verify(answer: AnswerDigest, sections: SectionStore): Promise<AnswerDigest> {
    if (answer.points.length === 0) return answer;
    const items: Array<{ index: number; point: string; citation: string; text: string }> = [];
    for (const [index, point] of answer.points.entries()) {
      const citation = point.citations[0];
      if (!citation) continue;
      const hash = citation.indexOf('#');
      if (hash <= 0) continue;
      const section = sections.getSections(citation.slice(0, hash))?.find((item) => item.heading === citation.slice(hash + 1));
      if (!section) continue;
      items.push({ index: index + 1, point: point.text, citation, text: section.text.slice(0, SECTION_TEXT_LIMIT) });
    }
    if (items.length === 0) return answer;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('citation verify timeout')), this.timeoutMs);
    timer.unref();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: items.map((item) => `[${item.index}] 结论：${item.point}\n引用：${item.citation}\n原文：\n${item.text}`).join('\n\n'),
            },
          ],
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`citation verify HTTP ${response.status}: ${text.slice(0, 200)}`);
    const payload = JSON.parse(text) as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('citation verifier 空 content');
    const parsed = JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) as { supported?: unknown };
    const supported = new Set(
      (Array.isArray(parsed.supported) ? parsed.supported : [])
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= 1 && value <= answer.points.length),
    );
    const points = answer.points.filter((_point, index) => supported.has(index + 1));
    const citations = [...new Set(points.flatMap((point) => point.citations))];
    const chars = points.reduce((sum, point) => sum + point.text.length, 0);
    return { points, citations, chars, tokensEstimate: Math.ceil(chars / 2) };
  }
}
