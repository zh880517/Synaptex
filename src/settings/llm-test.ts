/**
 * LLM「测试连接」（spec §4.3）：在本服务进程内发一次极轻量请求，不 boot DSH、不 spawn 子进程。
 *
 * 流程：`GET {baseUrl}/models` 优先（Bearer key）→ 404/405/501/5xx/网络错时回退
 * 最小 `POST {baseUrl}/chat/completions`（`max_tokens:1`，显式档位时带 `reasoning_effort`）；
 * 总超时 10s 覆盖两步。
 *
 * 安全（S3/S7）：`detail` **永不**包含 key、请求头集合或完整响应体 —— 所有文本先经
 * `redactLlmDetail()`；本模块不写任何日志。
 */
import { EFFORT_WIRE_VALUES, type ExplicitEffort } from './llm-catalog.js';

/** 测试连接总超时（spec §4.3）。 */
export const LLM_TEST_TIMEOUT_MS = 10_000;
/** `detail` 最大长度（避免把整段网关 HTML 回显给页面）。 */
export const LLM_TEST_DETAIL_MAX = 300;

export interface LlmTestInput {
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  /** `'auto'` 或缺省 = 不发 `reasoning_effort`。 */
  reasoningEffort?: string;
}

export interface LlmTestResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  /** 失败原因/降级说明；已脱敏（无 key、无请求头、无 userinfo、≤300 字符）。 */
  detail?: string;
}

export interface LlmTestDeps {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** 调用方已解析好的 key（DPAPI 或 env）；缺省时函数自己读 `env[apiKeyEnv]`。 */
  apiKey?: string;
  /** 缺省 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /** 缺省 `Date.now`。 */
  now?: () => number;
}

const AUTHORIZATION_LIKE = /\b(authorization|x-api-key|api-key|apikey)\b\s*:\s*[^\r\n]*/gi;
const BEARER_TOKEN = /\bBearer\s+[^\s"',;}]+/gi;
const URL_USERINFO = /\/\/[^/\s@]+@/g;

/**
 * 脱敏（唯一实现，`llm-secret-store.ts` 复用它处理 PowerShell stderr）：
 * ① 抹掉 apiKey 字面值；② `Bearer xxx` → `Bearer ***`；③ `authorization:` 类头整行值；
 * ④ URL userinfo（`//user:pass@host` → `//***@host`）；⑤ 截断到 `LLM_TEST_DETAIL_MAX`。
 */
export function redactLlmDetail(text: string, apiKey?: string): string {
  let out = text;
  if (apiKey !== undefined && apiKey.length > 0) out = out.split(apiKey).join('***');
  out = out.replace(BEARER_TOKEN, 'Bearer ***');
  out = out.replace(AUTHORIZATION_LIKE, (_match, name: string) => `${name}: ***`);
  out = out.replace(URL_USERINFO, '//***@');
  if (out.length <= LLM_TEST_DETAIL_MAX) return out;
  return `${out.slice(0, LLM_TEST_DETAIL_MAX - 1)}…`;
}

export function isOpenCodeGo(baseUrl: string): boolean {
  return baseUrl.replace(/\/+$/, '') === 'https://opencode.ai/inference/go/openai/v1';
}

function endpoint(baseUrl: string, suffix: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}${suffix}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 显式档位 → 请求体里的 `reasoning_effort`；`'auto'`/`off`/非法值 → 不发该字段。 */
function wireEffort(effort: string | undefined): string | undefined {
  if (effort === undefined || effort === 'auto') return undefined;
  const wire = EFFORT_WIRE_VALUES[effort as ExplicitEffort];
  return wire === undefined || wire === null ? undefined : wire;
}

/** `/models` 没给出可用结论时的原因（唯一用途：在最终 detail 里说明"为什么改用 chat"）。 */
interface ModelsNote {
  detail: string;
}

/** 解析 `{data:[{id}]}`；结构不认识时返回 `undefined`（当作"模型列表不可判定"）。 */
function parseModelIds(text: string): string[] | undefined {
  try {
    const parsed = JSON.parse(text) as { data?: unknown } | null;
    if (!Array.isArray(parsed?.data)) return undefined;
    const ids: string[] = [];
    for (const entry of parsed.data) {
      const id = (entry as { id?: unknown } | null)?.id;
      if (typeof id === 'string') ids.push(id);
    }
    return ids;
  } catch {
    return undefined;
  }
}

/**
 * 测试连接：`ok` 表示"能用当前设置发起一次真实请求并拿到 2xx"；`detail` 说明降级/失败原因。
 * 无 key 时仍然发匿名请求（部分网关允许）；`detail` 绝不提示 key 值。
 */
export async function testLlmConnection(
  input: LlmTestInput,
  deps: LlmTestDeps = {},
): Promise<LlmTestResult> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => Date.now());
  const timeoutMs = deps.timeoutMs ?? LLM_TEST_TIMEOUT_MS;
  const apiKey = (deps.apiKey ?? env[input.apiKeyEnv])?.trim();
  const started = now();

  const baseHeaders: Record<string, string> = { accept: 'application/json' };
  if (apiKey !== undefined && apiKey !== '') baseHeaders.authorization = `Bearer ${apiKey}`;

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`llm test timeout after ${timeoutMs}ms`)),
    timeoutMs,
  );
  timer.unref?.();

  const timeoutResult = (): LlmTestResult => ({
    ok: false,
    latencyMs: now() - started,
    model: input.model,
    detail: `超时（>${timeoutMs}ms）：网关未在 ${timeoutMs}ms 内响应。`,
  });

  try {
    // Go 的模型列表可匿名读取，不能证明订阅、密钥和所选模型可用。
    const direct = isOpenCodeGo(input.baseUrl);
    if (direct && !apiKey) return { ok: false, latencyMs: 0, model: input.model, detail: '请填写 OpenCode Go 密钥。' };
    // ① GET /models
    const modelsUrl = endpoint(input.baseUrl, '/models');
    let models: ModelsNote | undefined;
    if (!direct) try {
      const response = await fetchImpl(modelsUrl, { method: 'GET', redirect: 'error', headers: baseHeaders, signal: controller.signal });
      if (response.ok) {
        const ids = parseModelIds(await response.text().catch(() => ''));
        const detail = ids !== undefined && ids.length > 0 && !ids.includes(input.model)
          ? `模型 ${input.model} 未出现在 /models 列表（共 ${ids.length} 个）；仍可能可用。`
          : undefined;
        return {
          ok: true,
          latencyMs: now() - started,
          model: input.model,
          ...(detail === undefined ? {} : { detail }),
        };
      }
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          latencyMs: now() - started,
          model: input.model,
          detail: redactLlmDetail(`鉴权失败（HTTP ${response.status}）：请检查 API Key 或 apiKeyEnv。`, apiKey),
        };
      }
      // 404/405/501（端点不存在）与其它 4xx/5xx 一律回退：`/models` 不可用不等于 chat 不可用。
      models = { detail: `HTTP ${response.status}` };
    } catch (error) {
      if (controller.signal.aborted) return timeoutResult();
      models = { detail: `网络错误：${errorText(error)}` };
    }

    // ② 回退：最小 chat completion
    const chatUrl = endpoint(input.baseUrl, '/chat/completions');
    const body: Record<string, unknown> = {
      model: input.model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
    };
    const effort = wireEffort(input.reasoningEffort);
    if (effort !== undefined) body.reasoning_effort = effort;
    const headers = { ...baseHeaders, 'content-type': 'application/json' };
    try {
      const response = await fetchImpl(chatUrl, {
        method: 'POST', redirect: 'error',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (response.ok) {
        if (direct) {
          const reply = await response.json().catch(() => null) as { choices?: unknown[] } | null;
          if (!Array.isArray(reply?.choices) || !reply.choices.length) {
            return { ok: false, latencyMs: now() - started, model: input.model, detail: '未收到 Chat Completions 响应。' };
          }
        }
        const note = models?.detail === undefined ? undefined : `/models 不可用（${models.detail}），已改用 chat completions。`;
        return {
          ok: true,
          latencyMs: now() - started,
          model: input.model,
          ...(note === undefined ? {} : { detail: redactLlmDetail(note, apiKey) }),
        };
      }
      const text = await response.text().catch(() => '');
      const prefix = models === undefined ? '' : `/models 不可用（${models.detail}）；`;
      return {
        ok: false,
        latencyMs: now() - started,
        model: input.model,
        detail: redactLlmDetail(
          `${prefix}HTTP ${response.status}: ${text.slice(0, 200)}`,
          apiKey,
        ),
      };
    } catch (error) {
      if (controller.signal.aborted) return timeoutResult();
      const prefix = models === undefined ? '' : `/models 不可用（${models.detail}）；`;
      return {
        ok: false,
        latencyMs: now() - started,
        model: input.model,
        detail: redactLlmDetail(`${prefix}网络错误：${errorText(error)}`, apiKey),
      };
    }
  } finally {
    clearTimeout(timer);
  }
}
