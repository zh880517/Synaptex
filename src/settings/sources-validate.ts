/**
 * OpenViking 源配置的纯校验/归一化（T4，spec §5「校验」）。
 *
 * 职责边界（三层校验链的 ①，见 `.tmp/m2/reports/t4-plan.md` §2.4）：
 * - 只做**服务层新增口径**：条目形状、`baseUrl` 可解析 + http(s) + 无 userinfo、`id/kbUri/project`
 *   非空、`scope` 枚举、`enabled` 布尔；
 * - **不复制**唯一性规则（id 唯一 / `(baseUrl,kbUri)` 唯一 / 空字段 / scope 枚举）：逐条全过后交给
 *   `../config.js` 的 `validateSources()` 终判，保证「能读 = 能存」只有一套实现（单源/多源共用）；
 * - 逐条 **collect-all**（返回 `FieldError[]`），页面可一次显示所有字段错误；
 * - 错误消息**不回显**凭据：`baseUrl` 只给半脱敏 `协议//***@host`，解析失败时不回显原值。
 */
import { validateSources } from '../config.js';
import type { KbSourceConfig, SourceScope } from '../types.js';
import { fieldMessage, isConfigValidationError } from './errors.js';
import type { FieldError } from './types.js';

/** PUT / test 里的单源输入；`id` 只在多源列表里必填（单源走 `openviking.*`，不用本形状）。 */
export interface SourceInput {
  id?: string;
  baseUrl: string;
  kbUri: string;
  project: string;
  scope: SourceScope;
  enabled?: boolean;
}

/** 校验结果：`ok` 判别，便于调用方先收集错误再取值（不存在半成品值）。 */
export type Checked<T> = { ok: true; value: T } | { ok: false; error: FieldError };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 非空字符串字段（trim 后非空；返回 trim 值）。错误消息只给字段路径。 */
export function requireTextField(value: unknown, path: string): Checked<string> {
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, error: { path, message: `${path} 不能为空` } };
  }
  return { ok: true, value: value.trim() };
}

/**
 * `baseUrl` 口径（服务层比 `config.ts` 更严）：
 * 非空 → trim → `new URL()` 可解析 → 协议 http/https → 不含 userinfo。
 *
 * 为什么比 config 层更严：`config.ts` 的 `validateSources` 只保证「非空 + 无 userinfo」，
 * 这是历史兼容口径（非法 URL 在运行期由适配器给出脱敏错误）。管理页保存/测试连接是**用户输入**
 * 边界，必须在落盘前说清「这个地址根本用不了」，否则用户会保存一个永远连不上的源。
 */
export function checkBaseUrl(value: unknown, path: string): Checked<string> {
  const text = requireTextField(value, path);
  if (!text.ok) return text;
  const trimmed = text.value;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // 不回显原值：解析失败的字符串可能包含半截凭据（如 `http://u:p@`）。
    return { ok: false, error: { path, message: `${path} 需为合法 URL（含协议与主机，如 http://127.0.0.1:1933）` } };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: { path, message: `${path} 只支持 http/https 协议，实际: ${parsed.protocol.replace(/:$/, '')}` },
    };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    // F-6 同款口径：只给半脱敏 origin，绝不回显用户名/密码。
    return {
      ok: false,
      error: {
        path,
        message: `${path} 不能包含 URL 凭据（userinfo）：${parsed.protocol}//***@${parsed.host}；`
          + 'OpenViking 鉴权请用本机网络策略/服务端配置，不要写进 URL',
      },
    };
  }
  return { ok: true, value: trimmed };
}

/** baseUrl 的设备无关 identity：去掉尾部斜杠（与 `validateSources` 的判重口径一致）。 */
export function endpointKey(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/**
 * 单条目归一化：成功给 `value`；失败给 `error`（字段路径形如 `sources[1].baseUrl`）。
 * 只用于**多源列表**元素（`id` 必填）；单源保存走 `openviking.*`、测试连接只读 baseUrl/kbUri，
 * 都不经过本函数（避免为不存在的 id 编造占位值）。
 */
/** 写入路径允许的 source 字段（未知字段一律拒绝，防 `enabledd` 这类拼写被静默忽略）。 */
const SOURCE_FIELDS = new Set(['id', 'baseUrl', 'kbUri', 'project', 'scope', 'enabled']);

export interface NormalizeOptions {
  /**
   * 只对**写入路径**开启：拒绝未知字段。读取/展示路径保持宽松，
   * 以免旧 config.json 里的附加字段导致启动失败（E3 兼容）。
   */
  rejectUnknownFields?: boolean;
}

export function normalizeSourceEntry(
  raw: unknown,
  label: string,
  options: NormalizeOptions = {},
): Checked<KbSourceConfig> {
  if (!isPlainObject(raw)) return { ok: false, error: { path: label, message: `${label} 需为对象` } };

  if (options.rejectUnknownFields === true) {
    for (const key of Object.keys(raw)) {
      if (!SOURCE_FIELDS.has(key)) {
        return {
          ok: false,
          error: { path: `${label}.${key}`, message: `${label} 含未知字段 ${key}（只支持 ${[...SOURCE_FIELDS].join('/')}）` },
        };
      }
    }
  }

  const id = requireTextField(raw.id, `${label}.id`);
  if (!id.ok) return id;

  const baseUrl = checkBaseUrl(raw.baseUrl, `${label}.baseUrl`);
  if (!baseUrl.ok) return baseUrl;

  const kbUri = requireTextField(raw.kbUri, `${label}.kbUri`);
  if (!kbUri.ok) return kbUri;

  const project = requireTextField(raw.project, `${label}.project`);
  if (!project.ok) return project;

  const scope = raw.scope;
  if (scope !== 'project' && scope !== 'global') {
    return {
      ok: false,
      error: {
        path: `${label}.scope`,
        message: `${label}.scope 需为 project/global，实际: ${String(scope)}`,
      },
    };
  }

  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      return { ok: false, error: { path: `${label}.enabled`, message: `${label}.enabled 需为布尔值` } };
    }
    enabled = raw.enabled;
  }

  return {
    ok: true,
    value: {
      id: id.value,
      baseUrl: baseUrl.value,
      kbUri: kbUri.value,
      project: project.value,
      scope,
      enabled,
    },
  };
}

/**
 * 整表校验：逐条 collect-all（含 baseUrl 新规）→ 无错则交 `validateSources()` 做唯一性/枚举终判。
 * 返回 `sources: []` 时 `errors` 必然非空（调用方不得用半成品落盘）。
 */
export function validateSourceList(
  raw: unknown,
  label = 'sources',
  options: NormalizeOptions = {},
): { sources: KbSourceConfig[]; errors: FieldError[] } {
  if (!Array.isArray(raw)) {
    return { sources: [], errors: [{ path: label, message: `${label} 需为数组` }] };
  }
  const errors: FieldError[] = [];
  const normalized: KbSourceConfig[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = normalizeSourceEntry(raw[index], `${label}[${index}]`, options);
    if (!entry.ok) errors.push(entry.error);
    else normalized.push(entry.value);
  }
  if (errors.length > 0) return { sources: [], errors };
  try {
    return { sources: validateSources(normalized), errors: [] };
  } catch (err) {
    // 终判只可能是 ConfigValidationError；其它错误（不该出现）也归一成字段错误，不静默通过。
    if (isConfigValidationError(err)) return { sources: [], errors: [fieldMessage(err)] };
    return {
      sources: [],
      errors: [{ path: label, message: `${label} 校验失败：${err instanceof Error ? err.message : String(err)}` }],
    };
  }
}

/** `defaultProject` 的可用取值：enabled 且 `scope==='project'` 的 project（去重保序）。 */
export function projectChoices(sources: readonly KbSourceConfig[]): string[] {
  const out: string[] = [];
  for (const source of sources) {
    if (!source.enabled || source.scope !== 'project') continue;
    if (!out.includes(source.project)) out.push(source.project);
  }
  return out;
}
