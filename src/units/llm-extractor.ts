import type { KbSection } from '../types.js';
import type { DraftUnit, UnitAnchor, UnitType } from './types.js';
import type { UnitExtractor } from './pipeline.js';

/**
 * OpenAI-compatible chat-completions KB 提纯提取器。
 *
 * DSH 已经能 boot；这里先提供 provider-neutral 的 HTTP 适配器，便于在 M0.2 验证
 * prompt/JSON 契约，后续可替换/并列 DSH `ctx.llm` 适配器。产物一律 unverified。
 */

export interface LlmExtractorOptions {
  baseUrl: string;
  model: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxInputChars?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_INPUT_CHARS = 6000;
const SUMMARY_LIMIT = 80;
const DETAIL_LIMIT = 800;
const MAX_ANCHORS = 8;

const SYSTEM_PROMPT = `你是战斗代码知识库的提纯器。只输出一个 JSON 对象，不要 markdown 代码块，不要解释。
JSON 字段：
- type: "rule" | "skill" | "fact"（rule=约束/禁止/必须；skill=流程/链路/操作；fact=事实/字段/概念）
- triggerWhen: 一句话，说明什么场景会用到这条知识
- spikeSummary: 不超过 80 字的核心结论
- detail: 不超过 800 字，保留可执行细节与关键文件/行号
- anchors: 最多 8 个，数组，每项 {"kind":"file"|"symbol"|"command","value":"原文锚点"}
只根据给定 section 内容提炼，不补充外部知识；不确定的内容不要写成确定结论。`;

export class LlmExtractor implements UnitExtractor {
  readonly name = 'llm-v1';
  private readonly options: Required<Pick<LlmExtractorOptions, 'baseUrl' | 'model' | 'apiKey' | 'timeoutMs' | 'maxInputChars'>>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: LlmExtractorOptions) {
    this.options = {
      baseUrl: options.baseUrl.replace(/\/+$/, ''),
      model: options.model,
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxInputChars: options.maxInputChars ?? DEFAULT_INPUT_CHARS,
    };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async extract(section: KbSection): Promise<DraftUnit> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('LLM extract timeout')), this.options.timeoutMs);
    timer.unref();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.options.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.options.apiKey}`,
        },
        body: JSON.stringify({
          model: this.options.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: buildUserPrompt(section, this.options.maxInputChars) },
          ],
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`LLM HTTP ${response.status}: ${text.slice(0, 300)}`);
    const payload = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: unknown } }>;
      error?: { message?: unknown };
    };
    if (payload.error) throw new Error(`LLM error: ${String(payload.error.message ?? 'unknown')}`);
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('LLM 返回空 content');
    const parsed = parseUnitJson(content, section.heading);
    return {
      ...parsed,
      verificationState: 'unverified',
      source: { uri: section.uri, heading: section.heading },
    };
  }
}

function buildUserPrompt(section: KbSection, limit: number): string {
  return [
    `URI: ${section.uri}`,
    `heading: ${section.heading}`,
    'section:',
    section.text.slice(0, limit),
  ].join('\n');
}

interface ParsedUnit {
  type: UnitType;
  triggerWhen: string;
  spikeSummary: string;
  detail: string;
  anchors: UnitAnchor[];
}

function parseUnitJson(content: string, fallbackTrigger: string): ParsedUnit {
  const clean = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let raw: unknown;
  try {
    raw = JSON.parse(clean);
  } catch {
    throw new Error('LLM 返回不是合法 JSON');
  }
  if (typeof raw !== 'object' || raw === null) throw new Error('LLM JSON 必须是对象');
  const obj = raw as Record<string, unknown>;
  const type = obj.type === 'rule' || obj.type === 'skill' ? obj.type : 'fact';
  const triggerWhen = typeof obj.triggerWhen === 'string' && obj.triggerWhen.trim()
    ? obj.triggerWhen.trim()
    : fallbackTrigger;
  const spikeSummary = typeof obj.spikeSummary === 'string' ? obj.spikeSummary.trim().slice(0, SUMMARY_LIMIT) : '';
  if (!spikeSummary) throw new Error('LLM 缺少 spikeSummary');
  const detail = typeof obj.detail === 'string' ? obj.detail.trim().slice(0, DETAIL_LIMIT) : '';
  if (!detail) throw new Error('LLM 缺少 detail');
  const anchors: UnitAnchor[] = [];
  if (Array.isArray(obj.anchors)) {
    for (const item of obj.anchors) {
      if (typeof item !== 'object' || item === null) continue;
      const anchor = item as Record<string, unknown>;
      const kind = anchor.kind === 'symbol' || anchor.kind === 'command' ? anchor.kind : 'file';
      const value = typeof anchor.value === 'string' ? anchor.value.trim() : '';
      if (!value) continue;
      anchors.push({ kind, value });
      if (anchors.length >= MAX_ANCHORS) break;
    }
  }
  return { type, triggerWhen, spikeSummary, detail, anchors };
}
