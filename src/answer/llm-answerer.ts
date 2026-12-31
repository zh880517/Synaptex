import type { AnswerSection } from './distill.js';
import type { AnswerDigest, SearchContext } from '../types.js';
import { emptyAnswer, parseAnswerContent } from './parse.js';

export interface LlmAnswererOptions {
  baseUrl: string;
  model: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const SECTION_TEXT_LIMIT = 900;
const ANSWER_CHAR_LIMIT = 600;
const SYSTEM_PROMPT = `你是战斗代码知识库的最小答案生成器。只输出一个 JSON 对象，不要 markdown，不要解释。
输入会给出问题与编号的 KB section（S1、S2...）。
输出格式：
{"answerable": true|false, "points": [{"text": "一句话关键点", "citations": ["S1"]}]}
要求：
- 只回答“问题直接需要的关键点”，1~5 条，总长不超过 ${ANSWER_CHAR_LIMIT} 字；
- 不要背景铺垫、不要大段原文、不要重复问题；
- 每条必须引用支持它的 S 编号，只能引用输入中存在的 section；
- 如果 section 不足以回答，或问题问的是 KB 未记录的内容，answerable=false、points=[]；
- 不要编造输入中没有的结论。`;

/** 基于 top sections 生成 1~5 条最小关键点；不直接返回长文。 */
export class LlmAnswerer {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: LlmAnswererOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.model = options.model;
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  // context 仅用于 deep 工具的检索范围；本 answerer 不用工具，忽略即可。
  async answer(query: string, sections: readonly AnswerSection[], _context?: SearchContext): Promise<AnswerDigest> {
    if (sections.length === 0) return emptyAnswer();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('LLM answer timeout')), this.timeoutMs);
    timer.unref();
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: buildPrompt(query, sections) },
          ],
        }),
        signal: controller.signal,
      });
      // body 读取也必须受同一个 AbortSignal 约束。只在 fetch 返回后清理 timer
      // 会让上游返回 headers 后挂住时绕过 timeout。
      const text = await response.text();
      if (!response.ok) throw new Error(`LLM HTTP ${response.status}: ${text.slice(0, 300)}`);
      const payload = JSON.parse(text) as { choices?: Array<{ message?: { content?: unknown } }> };
      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new Error('LLM 返回空 content');
      return parseAnswerContent(content, sections);
    } finally {
      clearTimeout(timer);
    }
  }
}

function buildPrompt(query: string, sections: readonly AnswerSection[]): string {
  const context = sections.map((section, index) => {
    const sid = `S${index + 1}`;
    return `[${sid}] ${section.uri}#${section.heading}\n${section.text.slice(0, SECTION_TEXT_LIMIT)}`;
  }).join('\n\n');
  return `问题：${query}\n\nKB sections:\n${context}`;
}

