import { DEFAULT_ANSWER } from './answer/defaults.js';
import { MARKDOWN_URL, validateMarkdownRoot } from './kb/markdown.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { serializeConfig, writeConfigAtomic } from './settings/config-store.js';
import type { FileOps, TimerApi } from './settings/types.js';
import type {
  AnswerConfig,
  AppConfig,
  EmbeddingConfig,
  FederationConfig,
  GatewayConfig,
  KbSourceConfig,
  LlmConfig,
  MemoryToolConfig,
  MemoryTransport,
  ReasoningEffort,
  SourceScope,
} from './types.js';

/**
 * 配置校验错误：`message` 与历史 `new Error(...)` 逐字一致（既有测试用 regex 断言），
 * 额外携带 `path`（配置路径，如 `llm.reasoningEffort`；整份文档非法时为空串），
 * 供 settings 层做字段级错误与 HTTP `{error:{fields}}` 映射。
 */
export class ConfigValidationError extends Error {
  readonly path: string | undefined;

  constructor(message: string, path?: string) {
    super(message);
    this.name = 'ConfigValidationError';
    this.path = path;
  }
}

/** `llm.reasoningEffort` 合法值域（默认 `auto`）。 */
export const REASONING_EFFORTS = ['auto', 'off', 'low', 'medium', 'high'] as const;

const DEFAULT_GATEWAY: GatewayConfig = {
  topK: 5,
  candidateLimit: 20,
  maxPerDoc: 2,
  docWeight: 0.45,
  lexWeight: 0.55,
  headingBonus: 0.15,
  bodyBonus: 0.03,
  existenceCoverage: 0.8,
  minLexical: 0,
  // global source 最终分数权重（0.9 ≈ 10% 影响）；只在多 source 检索生效。
  globalWeight: 0.9,
  // global source 最多保留条数；project source 不限。
  globalQuota: 2,
  // 单 source find 超时，保护多 source 并行时的 p95。
  sourceTimeoutMs: 5_000,
};

const DEFAULT_LLM: LlmConfig = {
  baseUrl: 'https://llm.moontontech.net/v1',
  model: 'deepseek-flash',
  apiKeyEnv: 'LITLLM_API_KEY',
  api: 'chat-completions',
  // D6：默认思考强度 auto（省略则交适配器默认）；显式档位由模型目录校验（T3）。
  reasoningEffort: 'auto',
};

/** 记忆联邦缺省值：默认关闭；只有显式 `federation.enabled=true` 才启用。 */
const DEFAULT_FEDERATION = {
  enabled: false,
  maxRefs: 3,
  perToolLimit: 3,
  timeoutMs: 800,
} as const;

/** 记忆工具缺省值（与 plan §2.2 派生规则一致）。 */
const DEFAULT_MEMORY_SEARCH_PATH = '/api/v1/search/find';
const DEFAULT_MEMORY_TOOL = 'find';
const DEFAULT_SNIPPET_CHARS = 240;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 10_000;
const MIN_SNIPPET_CHARS = 40;
const MAX_SNIPPET_CHARS = 2_000;
const MAX_REFS_LIMIT = 10;

export function defaultConfig(): AppConfig {
  return {
    openviking: {
      baseUrl: 'http://127.0.0.1:1933',
      kbUri: 'viking://resources/mlbb/battle',
      project: 'mltrunk',
    },
    server: {
      host: '127.0.0.1',
      port: 4318,
    },
    gateway: { ...DEFAULT_GATEWAY },
    llm: { ...DEFAULT_LLM },
    answer: { ...DEFAULT_ANSWER, budget: { ...DEFAULT_ANSWER.budget } },
  };
}

/** 派生/校验后的 source 列表。sources 非空用它；否则由 openviking 派生单 source。非法配置抛错。 */
export function resolveSources(config: AppConfig): KbSourceConfig[] {
  const raw = config.sources;
  // 显式 sources 必须是数组（`sources: null`/'x' 等不得静默忽略）；空数组仍按旧配置派生。
  if (raw !== undefined && !Array.isArray(raw)) {
    throw new ConfigValidationError('配置 sources 需为数组', 'sources');
  }
  if (Array.isArray(raw) && raw.length > 0) return validateSources(raw);
  // 旧配置（无 sources）：派生 default source，行为与 M1.1 一致。
  return validateSources([
    {
      id: 'default',
      baseUrl: config.openviking.baseUrl,
      kbUri: config.openviking.kbUri,
      project: config.openviking.project,
      scope: 'project',
      enabled: true,
    },
  ]);
}

/** 仅精确匹配保留地址，避免 local: 拼写错误静默走远端适配器。 */
function sourceRoot(baseUrl: string, raw: unknown, label: string): string {
  const kbUri = requireString(raw, `${label}.kbUri`);
  if (baseUrl === MARKDOWN_URL) {
    const error = validateMarkdownRoot(kbUri);
    if (error) throw new ConfigValidationError(error, `${label}.kbUri`);
    return path.resolve(kbUri);
  }
  if (/^local:/i.test(baseUrl)) {
    throw new ConfigValidationError(`本地 Markdown 源地址必须为 ${MARKDOWN_URL}`, `${label}.baseUrl`);
  }
  return kbUri;
}

/** 校验并规范化显式 sources：id 唯一、(baseUrl,kbUri) 唯一、字段非空、scope 枚举。 */
export function validateSources(input: readonly KbSourceConfig[]): KbSourceConfig[] {
  const ids = new Set<string>();
  const endpoints = new Set<string>();
  return input.map((raw, index) => {
    const label = `sources[${index}]`;
    if (typeof raw !== 'object' || raw === null) throw new ConfigValidationError(`配置 ${label} 非法：应为对象`, label);
    const id = requireString(raw.id, `${label}.id`);
    const baseUrl = requireString(raw.baseUrl, `${label}.baseUrl`);
    // F-6（T4 闭合）：多源 baseUrl 与 openviking.baseUrl/llm.baseUrl 同一口径，禁止 userinfo 凭据；
    // 放在唯一校验入口内，`loadConfig`（启动）与 settings 写路径都 fail fast。错误消息只给半脱敏 URL。
    assertUrlHasNoCredentials(baseUrl, `${label}.baseUrl`);
    const kbUri = sourceRoot(baseUrl, raw.kbUri, label);
    const project = requireString(raw.project, `${label}.project`);
    const scope = raw.scope;
    if (scope !== 'project' && scope !== 'global') {
      throw new ConfigValidationError(`配置 ${label}.scope 需为 project/global，实际: ${String(scope)}`, `${label}.scope`);
    }
    const enabled = raw.enabled === undefined ? true : raw.enabled;
    if (typeof enabled !== 'boolean') throw new ConfigValidationError(`配置 ${label}.enabled 需为布尔值`, `${label}.enabled`);
    if (ids.has(id)) throw new ConfigValidationError(`配置 sources 存在重复 id: ${id}`, `${label}.id`);
    ids.add(id);
    // baseUrl 尾斜杠不影响指向同一个 KB，比较前归一化。
    const rootKey = baseUrl === MARKDOWN_URL && process.platform === 'win32' ? kbUri.toLowerCase() : kbUri;
    const endpoint = `${baseUrl.replace(/\/+$/, '')}\u0000${rootKey}`;
    if (endpoints.has(endpoint)) {
      if (baseUrl === MARKDOWN_URL) {
        throw new ConfigValidationError('配置 sources 存在重复的本地 Markdown 目录', `${label}.kbUri`);
      }
      throw new ConfigValidationError(`配置 sources 存在重复 KB（baseUrl+kbUri）: ${baseUrl} ${kbUri}`, `${label}.baseUrl`);
    }
    endpoints.add(endpoint);
    return { id, baseUrl, kbUri, project, scope, enabled };
  });
}

/** 校验/规范化后的记忆联邦配置（T5 用它构造适配器与 wrapper）。 */
export interface ResolvedMemoryTools {
  /** 全局开关：config.federation.enabled === true；缺省 false。 */
  enabled: boolean;
  /** toolRefs 总上限。 */
  maxRefs: number;
  /** 每工具候选条数。 */
  perToolLimit: number;
  /** 默认单工具超时（ms）。 */
  timeoutMs: number;
  /** 已校验/规范化的工具配置（缺省填充）；无 memoryTools 时为空数组。 */
  tools: MemoryToolConfig[];
}

/**
 * memoryTools/federation 派生 + 校验：缺省填充、范围检查、id 唯一。
 * 非法配置一律抛错（`loadConfig` 加载期 fail fast）；无 memoryTools 时返回 enabled 跟配置、
 * tools=[]（是否真的构造联邦由调用方按 tools.length 决定）。
 */
export function resolveMemoryTools(config: AppConfig): ResolvedMemoryTools {
  const rawFederation = config.federation;
  if (rawFederation !== undefined && !isPlainObject(rawFederation)) {
    throw new ConfigValidationError('配置 federation 需为对象', 'federation');
  }
  const rawTools = config.memoryTools;
  if (rawTools !== undefined && !Array.isArray(rawTools)) {
    throw new ConfigValidationError('配置 memoryTools 需为数组', 'memoryTools');
  }
  const federation = (rawFederation ?? {}) as FederationConfig;
  const enabled = optionalBoolean(federation.enabled, 'federation.enabled') ?? DEFAULT_FEDERATION.enabled;
  const maxRefs = optionalIntInRange(
    federation.maxRefs,
    'federation.maxRefs',
    1,
    MAX_REFS_LIMIT,
    DEFAULT_FEDERATION.maxRefs,
  );
  const perToolLimit = optionalIntInRange(
    federation.perToolLimit,
    'federation.perToolLimit',
    1,
    MAX_REFS_LIMIT,
    maxRefs,
  );
  const timeoutMs = optionalIntInRange(
    federation.timeoutMs,
    'federation.timeoutMs',
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
    DEFAULT_FEDERATION.timeoutMs,
  );
  const tools = validateMemoryTools(rawTools ?? [], { perToolLimit, timeoutMs });
  return { enabled, maxRefs, perToolLimit, timeoutMs, tools };
}

export interface MemoryToolDefaults {
  /** 工具 quota 缺省值（= federation.perToolLimit）。 */
  perToolLimit?: number;
  /** 工具 timeoutMs 缺省值（= federation.timeoutMs）。 */
  timeoutMs?: number;
}

/**
 * 单独校验/规范化显式 memoryTools（供 resolveMemoryTools 与单测使用）。
 * 规则见 plan §2.2：id 唯一、transport 枚举、http 必须 url 且不得带 mcp 字段、
 * mcp 必须 url/command 二选一、timeout/quota/snippetChars 范围、scopeMap/headers/env 形状。
 * 注意：始终校验显式 tools（即使 federation.enabled=false），避免静默坏配置。
 */
export function validateMemoryTools(
  input: readonly MemoryToolConfig[],
  defaults: MemoryToolDefaults = {},
): MemoryToolConfig[] {
  const perToolLimitDefault = defaults.perToolLimit ?? DEFAULT_FEDERATION.perToolLimit;
  const timeoutDefault = defaults.timeoutMs ?? DEFAULT_FEDERATION.timeoutMs;
  // `memoryTools: null` 等类型错误不得静默当空数组；由 resolveMemoryTools 先行检查。
  if (!Array.isArray(input)) throw new ConfigValidationError('配置 memoryTools 需为数组', 'memoryTools');
  const ids = new Set<string>();
  return input.map((raw, index) => {
    const label = `memoryTools[${index}]`;
    if (!isPlainObject(raw)) throw new ConfigValidationError(`配置 ${label} 非法：应为对象`, label);
    const id = requireString(raw.id, `${label}.id`);
    if (ids.has(id)) throw new ConfigValidationError(`配置 memoryTools 存在重复 id: ${id}`, `${label}.id`);
    ids.add(id);

    const transport = memoryTransportOf(raw.transport, `${label}.transport`);
    const enabled = optionalBoolean(raw.enabled, `${label}.enabled`) ?? true;
    const targetUri = optionalTrimmedString(raw.targetUri, `${label}.targetUri`);
    const scopeMap = optionalScopeMap(raw.scopeMap, `${label}.scopeMap`);
    const timeoutMs = optionalIntInRange(
      raw.timeoutMs,
      `${label}.timeoutMs`,
      MIN_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
      timeoutDefault,
    );
    const quota = optionalIntAtLeast(raw.quota, `${label}.quota`, 1, perToolLimitDefault);
    const snippetChars = optionalIntInRange(
      raw.snippetChars,
      `${label}.snippetChars`,
      MIN_SNIPPET_CHARS,
      MAX_SNIPPET_CHARS,
      DEFAULT_SNIPPET_CHARS,
    );
    // http 专属字段先做类型校验（mcp 显式提供这些字段也不静默接受坏类型）。
    const searchPath = optionalTrimmedString(raw.searchPath, `${label}.searchPath`);
    const apiKeyEnv = optionalTrimmedString(raw.apiKeyEnv, `${label}.apiKeyEnv`);
    const headers = optionalStringRecord(raw.headers, `${label}.headers`);
    const scoreThreshold = optionalNumberInRange(raw.scoreThreshold, `${label}.scoreThreshold`, 0, 1);
    const url = optionalTrimmedString(raw.url, `${label}.url`);
    const command = optionalTrimmedString(raw.command, `${label}.command`);
    // S-1：http/mcp 的 url 均不得含 userinfo 凭据（否则会随运行期错误进入 federation.errors）。
    if (url !== undefined) assertUrlHasNoCredentials(url, `${label}.url`);

    if (transport === 'http') {
      if (url === undefined) throw new ConfigValidationError(`配置 ${label}.url 不能为空`, `${label}.url`);
      if (command !== undefined) throw new ConfigValidationError(`配置 ${label} transport=http 时不能提供 command`, `${label}.command`);
      if (raw.args !== undefined) throw new ConfigValidationError(`配置 ${label} transport=http 时不能提供 args`, `${label}.args`);
      if (raw.env !== undefined) throw new ConfigValidationError(`配置 ${label} transport=http 时不能提供 env`, `${label}.env`);
      if (raw.tool !== undefined) {
        throw new ConfigValidationError(`配置 ${label} transport=http 时不能提供 tool`, `${label}.tool`);
      }
      const normalized: MemoryToolConfig = {
        id,
        transport,
        enabled,
        url,
        searchPath: searchPath ?? DEFAULT_MEMORY_SEARCH_PATH,
        timeoutMs,
        quota,
        snippetChars,
      };
      if (apiKeyEnv !== undefined) normalized.apiKeyEnv = apiKeyEnv;
      if (headers !== undefined) normalized.headers = headers;
      if (scoreThreshold !== undefined) normalized.scoreThreshold = scoreThreshold;
      if (targetUri !== undefined) normalized.targetUri = targetUri;
      if (scopeMap !== undefined) normalized.scopeMap = scopeMap;
      return normalized;
    }

    // transport === 'mcp'：url（streamable HTTP）与 command/args/env（stdio）二选一。
    if (url !== undefined && command !== undefined) {
      throw new ConfigValidationError(`配置 ${label} transport=mcp 时不能同时提供 url 和 command`, label);
    }
    if (url === undefined && command === undefined) {
      throw new ConfigValidationError(`配置 ${label} transport=mcp 时需提供 url 或 command（二选一）`, label);
    }
    if (scoreThreshold !== undefined) {
      throw new ConfigValidationError(`配置 ${label} transport=mcp 时不能提供 scoreThreshold`, `${label}.scoreThreshold`);
    }
    const tool = raw.tool === undefined ? DEFAULT_MEMORY_TOOL : requireString(raw.tool, `${label}.tool`);
    const args = optionalStringArray(raw.args, `${label}.args`);
    const env = optionalStringRecord(raw.env, `${label}.env`);
    const normalized: MemoryToolConfig = {
      id,
      transport,
      enabled,
      tool,
      timeoutMs,
      quota,
      snippetChars,
    };
    if (url !== undefined) normalized.url = url;
    if (command !== undefined) normalized.command = command;
    if (args !== undefined) normalized.args = args;
    if (env !== undefined) normalized.env = env;
    if (targetUri !== undefined) normalized.targetUri = targetUri;
    if (scopeMap !== undefined) normalized.scopeMap = scopeMap;
    return normalized;
  });
}

export interface ResolvedDefaultProject {
  project?: string;
  /** 无 enabled project source 时的诊断；调用方决定是否打 warning。 */
  warning?: string;
}

/**
 * defaultProject 派生：显式 config.defaultProject → 旧 openviking.project（匹配时）→ 首个 enabled
 * project source。显式 defaultProject 不匹配任何 enabled project source 时抛错；只有 global
 * source 时返回 undefined + warning（无 project 上下文只查 global）。
 */
export function resolveDefaultProject(
  config: AppConfig,
  sources: readonly KbSourceConfig[] = resolveSources(config),
): ResolvedDefaultProject {
  const projectSources = sources.filter((source) => source.enabled && source.scope === 'project');
  // defaultProject 存在即必须是字符串；数字/null 等不得静默当作未设置。
  const rawDefault = config.defaultProject;
  if (rawDefault !== undefined && typeof rawDefault !== 'string') {
    throw new ConfigValidationError('配置 defaultProject 需为字符串', 'defaultProject');
  }
  const explicit = typeof rawDefault === 'string' ? rawDefault.trim() : '';
  if (explicit) {
    if (!projectSources.some((source) => source.project === explicit)) {
      const available = projectSources.map((source) => source.project).join(', ');
      throw new ConfigValidationError(
        `配置 defaultProject='${explicit}' 不匹配任何 enabled project source（可用: ${available || '无'}）`,
        'defaultProject',
      );
    }
    return { project: explicit };
  }
  // 旧字段只作偏好：匹配才用，不匹配不报错（回退首个 project source）。
  const legacy = typeof config.openviking?.project === 'string' ? config.openviking.project.trim() : '';
  if (legacy && projectSources.some((source) => source.project === legacy)) return { project: legacy };
  const first = projectSources[0];
  if (first) return { project: first.project };
  return {
    warning: '没有 enabled project source：defaultProject 为空，检索只查 scope=global 的 source',
  };
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigValidationError(`配置 ${label} 不能为空`, label);
  }
  return value.trim();
}

/** 控制字符（含换行/制表/NUL/DEL）：会破坏单行约束（YAML/prompt/日志）。 */
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

/**
 * LLM 段的严格字符串（I-5）：拒绝控制字符与首尾空白，且**不做 trim 归一**。
 *
 * 为什么不用 `requireString`：`llm.baseUrl/model/apiKeyEnv` 会原样进运行时 `cordis.patch.yml`
 * 的单引号标量；换行会截断 YAML 并注入额外键，首尾空白则让"保存的值"与"实际生效的值"不一致。
 * 保存路径必须在写盘前 fail fast（否则首次 DSH boot 才失败，且没有回滚）。
 */
function requireExactString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigValidationError(`配置 ${label} 不能为空`, label);
  }
  if (value !== value.trim() || CONTROL_CHAR.test(value)) {
    throw new ConfigValidationError(
      `配置 ${label} 不得包含控制字符或首尾空白（实际值含 ${value.length} 字符）`,
      label,
    );
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalTrimmedString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, label);
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new ConfigValidationError(`配置 ${label} 需为布尔值`, label);
  return value;
}

function optionalIntInRange(
  value: unknown,
  label: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ConfigValidationError(`配置 ${label} 需为 ${min}..${max} 的整数`, label);
  }
  if (value < min || value > max) {
    throw new ConfigValidationError(`配置 ${label} 需为 ${min}..${max} 的整数，实际: ${value}`, label);
  }
  return value;
}

function optionalIntAtLeast(value: unknown, label: string, min: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new ConfigValidationError(`配置 ${label} 需为 >= ${min} 的整数`, label);
  }
  return value;
}

function optionalNumberInRange(value: unknown, label: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new ConfigValidationError(`配置 ${label} 需为 ${min}..${max} 的数值`, label);
  }
  return value;
}

function optionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ConfigValidationError(`配置 ${label} 需为 string[]`, label);
  }
  return [...value];
}

/** 环境变量 / 请求头映射：键非空、值为字符串（保留原值，不 trim）。 */
function optionalStringRecord(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new ConfigValidationError(`配置 ${label} 需为字符串映射`, label);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key.trim() === '' || typeof item !== 'string') {
      throw new ConfigValidationError(`配置 ${label} 需为字符串映射`, label);
    }
    out[key] = item;
  }
  return out;
}

/** scopeMap：project → targetUri 的非空字符串映射（两端 trim）。 */
function optionalScopeMap(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const message = `配置 ${label} 需为 project→targetUri 的字符串映射`;
  if (!isPlainObject(value)) throw new ConfigValidationError(message, label);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') throw new ConfigValidationError(message, label);
    const project = key.trim();
    const targetUri = item.trim();
    if (project === '' || targetUri === '') throw new ConfigValidationError(message, label);
    out[project] = targetUri;
  }
  return out;
}

/**
 * S-1：配置期拒绝 `memoryTools[].url` 中的 userinfo 凭据（`http://user:pass@host`）。
 * 凭据会随 fetch/undici 错误 message 进入响应 `federation.errors`，必须在加载期 fail fast。
 * 错误消息只给半脱敏 URL（`协议//***@host/path`），绝不回显用户名/密码原文；
 * 非法 URL（格式错误）不在此拦截，由运行期适配器给出已脱敏的稳定错误。
 */
/**
 * S7/S-1：拒绝 URL userinfo 凭据。
 *
 * 解析失败时**也必须**拦截：`http://alice:s3cr3t@` 这类不合法的 URL 若放行，凭据会原样
 * 进入 config.json / 视图 / diff（审查 T4-F1 已复现）。因此先用正则兜底判定 userinfo，
 * 再走 URL 解析的精确错误文案。错误消息只给半脱敏 URL，不回显凭据。
 */
function assertUrlHasNoCredentials(value: string, label: string): void {
  const looksLikeUserinfo = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*@/i.test(value);
  let parsed: URL | undefined;
  try {
    parsed = new URL(value);
  } catch {
    parsed = undefined;
  }
  if (parsed !== undefined) {
    if (parsed.username === '' && parsed.password === '') return;
    const redacted = `${parsed.protocol}//***@${parsed.host}${parsed.pathname}`;
    throw new ConfigValidationError(
      `配置 ${label} 不能包含 URL 凭据（userinfo），请改用 apiKeyEnv/环境变量鉴权：${redacted}`,
      label,
    );
  }
  if (!looksLikeUserinfo) return;
  // 解析失败但形态上确有 userinfo：只给 host 部分的半脱敏提示。
  const redacted = value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1***@');
  throw new ConfigValidationError(
    `配置 ${label} 不能包含 URL 凭据（userinfo），请改用 apiKeyEnv/环境变量鉴权：${redacted}`,
    label,
  );
}

function memoryTransportOf(value: unknown, label: string): MemoryTransport {
  const transport = value === undefined ? 'http' : value;
  if (transport !== 'http' && transport !== 'mcp') {
    throw new ConfigValidationError(`配置 ${label} 需为 http/mcp，实际: ${String(value)}`, label);
  }
  return transport;
}

/** 数据目录：$SYNAPTEX_HOME > %APPDATA%/Synaptex > ~/.synaptex */
export function dataDir(): string {
  const envHome = process.env.SYNAPTEX_HOME?.trim();
  if (envHome) return path.resolve(envHome);
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'Synaptex');
  }
  return path.join(homedir(), '.synaptex');
}

export function configPath(): string {
  return path.join(dataDir(), 'config.json');
}

export function ensureDataDir(): string {
  const dir = dataDir();
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * `llm` 段整体校验（单一入口：默认值与用户配置都经过这里）。
 * T2 只做「合法旧值能存能读 + reasoningEffort 值域」；key/模型目录属 T3。
 */
function validateLlmSection(llm: LlmConfig): LlmConfig {
  // I-5：baseUrl/model/apiKeyEnv 会原样进运行时 profile，必须拒绝控制字符与首尾空白。
  const baseUrl = requireExactString(llm.baseUrl, 'llm.baseUrl');
  // S7/S-1：凭据不得进日志/错误/配置文件（错误消息只给半脱敏 URL）。
  assertUrlHasNoCredentials(baseUrl, 'llm.baseUrl');
  if (llm.api !== 'chat-completions') {
    throw new ConfigValidationError(
      `配置 llm.api 需为 chat-completions（Phase 1 固定），实际: ${String(llm.api)}`,
      'llm.api',
    );
  }
  const model = requireExactString(llm.model, 'llm.model');
  const apiKeyEnv = requireExactString(llm.apiKeyEnv, 'llm.apiKeyEnv');
  if (apiKeyEnv === 'STRATA_API_KEY' && !['127.0.0.1', '[::1]'].includes(URL.parse(baseUrl)?.hostname ?? '')) {
    throw new ConfigValidationError('Strata 预设请使用本机回环地址。', 'llm.baseUrl');
  }
  const effort = llm.reasoningEffort ?? 'auto';
  if (!(REASONING_EFFORTS as readonly string[]).includes(effort)) {
    throw new ConfigValidationError(
      `配置 llm.reasoningEffort 需为 ${REASONING_EFFORTS.join('/')} 之一，实际: ${String(effort)}`,
      'llm.reasoningEffort',
    );
  }
  return {
    baseUrl,
    api: 'chat-completions',
    model,
    apiKeyEnv,
    reasoningEffort: effort as ReasoningEffort,
  };
}

/** 有限数值校验（拒绝 NaN/Infinity/非数字/字符串数字）。 */
function requireFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfigValidationError(`配置 ${label} 需为有限数值，实际: ${String(value)}`, label);
  }
  return value;
}

function requireIntegerAtLeast(value: unknown, label: string, min: number): number {
  const num = requireFiniteNumber(value, label);
  if (!Number.isInteger(num) || num < min) {
    throw new ConfigValidationError(`配置 ${label} 需为 >= ${min} 的整数，实际: ${String(value)}`, label);
  }
  return num;
}

function requireUnitInterval(value: unknown, label: string): number {
  const num = requireFiniteNumber(value, label);
  if (num < 0 || num > 1) {
    throw new ConfigValidationError(`配置 ${label} 需在 [0,1] 区间，实际: ${String(value)}`, label);
  }
  return num;
}

function requireBooleanValue(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ConfigValidationError(`配置 ${label} 需为布尔值，实际: ${String(value)}`, label);
  }
  return value;
}

const ANSWER_MODES = ['auto', 'fast', 'deep'] as const;
const CITATION_CHECK_MODES = ['off', 'heuristic', 'strict'] as const;
const ANSWERABILITY_MODES = ['off', 'heuristic'] as const;

/**
 * `openviking` 段整体校验（旧单源配置）：字段非空、baseUrl 不含凭据。
 * 多源 `sources[]` 的校验在 `validateSources`（`resolveSources` 调用）。
 */
function validateOpenvikingSection(openviking: AppConfig['openviking']): AppConfig['openviking'] {
  const baseUrl = requireString(openviking.baseUrl, 'openviking.baseUrl');
  // S7：凭据不得进配置文件/日志（错误消息只给半脱敏 URL）。
  assertUrlHasNoCredentials(baseUrl, 'openviking.baseUrl');
  return {
    baseUrl,
    kbUri: sourceRoot(baseUrl, openviking.kbUri, 'openviking'),
    project: requireString(openviking.project, 'openviking.project'),
  };
}

/** `server` 段：host 非空、port 为 1..65535 整数（回环限制在 startService 判定）。 */
function validateServerSection(server: AppConfig['server']): AppConfig['server'] {
  const host = requireString(server.host, 'server.host');
  const port = requireIntegerAtLeast(server.port, 'server.port', 1);
  if (port > 65535) {
    throw new ConfigValidationError(`配置 server.port 需在 1..65535，实际: ${String(server.port)}`, 'server.port');
  }
  return { host, port };
}

/** `gateway` 段：计数为整数、权重为 [0,1]（非法段不得“写盘成功但加载静默默认”）。 */
function validateGatewaySection(gateway: GatewayConfig): GatewayConfig {
  return {
    topK: requireIntegerAtLeast(gateway.topK, 'gateway.topK', 1),
    candidateLimit: requireIntegerAtLeast(gateway.candidateLimit, 'gateway.candidateLimit', 1),
    maxPerDoc: requireIntegerAtLeast(gateway.maxPerDoc, 'gateway.maxPerDoc', 1),
    docWeight: requireUnitInterval(gateway.docWeight, 'gateway.docWeight'),
    lexWeight: requireUnitInterval(gateway.lexWeight, 'gateway.lexWeight'),
    headingBonus: requireUnitInterval(gateway.headingBonus, 'gateway.headingBonus'),
    bodyBonus: requireUnitInterval(gateway.bodyBonus, 'gateway.bodyBonus'),
    existenceCoverage: requireUnitInterval(gateway.existenceCoverage, 'gateway.existenceCoverage'),
    minLexical: requireUnitInterval(gateway.minLexical, 'gateway.minLexical'),
    globalWeight: requireUnitInterval(gateway.globalWeight, 'gateway.globalWeight'),
    globalQuota: requireIntegerAtLeast(gateway.globalQuota, 'gateway.globalQuota', 0),
    sourceTimeoutMs: requireIntegerAtLeast(gateway.sourceTimeoutMs, 'gateway.sourceTimeoutMs', 1),
  };
}

/** `answer` 段：枚举严格校验（避免 `citationCheck:'bogus'` 落进 strict 分支）+ 数值区间。 */
function validateAnswerSection(answer: AnswerConfig): AnswerConfig {
  const mode = answer.mode;
  if (!(ANSWER_MODES as readonly string[]).includes(mode)) {
    throw new ConfigValidationError(`配置 answer.mode 需为 ${ANSWER_MODES.join('/')} 之一，实际: ${String(mode)}`, 'answer.mode');
  }
  const citationCheck = answer.citationCheck;
  if (!(CITATION_CHECK_MODES as readonly string[]).includes(citationCheck)) {
    throw new ConfigValidationError(
      `配置 answer.citationCheck 需为 ${CITATION_CHECK_MODES.join('/')} 之一，实际: ${String(citationCheck)}`,
      'answer.citationCheck',
    );
  }
  const answerability = answer.answerability;
  if (!(ANSWERABILITY_MODES as readonly string[]).includes(answerability)) {
    throw new ConfigValidationError(
      `配置 answer.answerability 需为 ${ANSWERABILITY_MODES.join('/')} 之一，实际: ${String(answerability)}`,
      'answer.answerability',
    );
  }
  return {
    ...answer,
    useDsh: requireBooleanValue(answer.useDsh, 'answer.useDsh'),
    mode,
    citationCheck,
    answerability,
    candidateTopK: requireIntegerAtLeast(answer.candidateTopK, 'answer.candidateTopK', 1),
    timeoutMs: requireIntegerAtLeast(answer.timeoutMs, 'answer.timeoutMs', 1),
    verifyCitations: requireBooleanValue(answer.verifyCitations, 'answer.verifyCitations'),
    multiHopPrompt: requireBooleanValue(answer.multiHopPrompt, 'answer.multiHopPrompt'),
    citationMinSupport: requireUnitInterval(answer.citationMinSupport, 'answer.citationMinSupport'),
    citationKeepSupport: requireUnitInterval(answer.citationKeepSupport, 'answer.citationKeepSupport'),
    answerabilityMinLexical: requireFiniteNumber(answer.answerabilityMinLexical, 'answer.answerabilityMinLexical'),
    answerabilityMinScore: requireFiniteNumber(answer.answerabilityMinScore, 'answer.answerabilityMinScore'),
    sectionTextLimit: requireIntegerAtLeast(answer.sectionTextLimit, 'answer.sectionTextLimit', 0),
    promptCharLimit: requireIntegerAtLeast(answer.promptCharLimit, 'answer.promptCharLimit', 0),
    maxAnswerChars: requireIntegerAtLeast(answer.maxAnswerChars, 'answer.maxAnswerChars', 0),
    budget: {
      maxToolCalls: requireIntegerAtLeast(answer.budget?.maxToolCalls, 'answer.budget.maxToolCalls', 0),
      maxSearchCalls: requireIntegerAtLeast(answer.budget?.maxSearchCalls, 'answer.budget.maxSearchCalls', 0),
      maxExpandCalls: requireIntegerAtLeast(answer.budget?.maxExpandCalls, 'answer.budget.maxExpandCalls', 0),
    },
  };
}

/** 已知配置段必须是对象：`gateway: 5` 这类值不得被 spread 静默丢弃后“写入成功”。 */
const SECTION_KEYS = ['openviking', 'server', 'gateway', 'llm', 'answer', 'embedding'] as const;

function assertSectionObjects(input: Record<string, unknown>): void {
  for (const key of SECTION_KEYS) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (!isPlainObject(value)) {
      throw new ConfigValidationError(`配置 ${key} 需为对象`, key);
    }
  }
  if (input.answer !== undefined && isPlainObject(input.answer)) {
    const budget = (input.answer as Record<string, unknown>).budget;
    if (budget !== undefined && budget !== null && !isPlainObject(budget)) {
      throw new ConfigValidationError('配置 answer.budget 需为对象', 'answer.budget');
    }
  }
}

export const DEFAULT_EMBEDDING: Readonly<EmbeddingConfig> = Object.freeze({
  provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'bge-m3',
  dimensions: 1024, mode: 'hybrid', revision: 0,
});

export function validateEmbedding(input: Partial<EmbeddingConfig>): EmbeddingConfig {
  const { provider, baseUrl, model, dimensions, mode, revision } = { ...DEFAULT_EMBEDDING, ...input };
  if (provider !== 'ollama' && provider !== 'openai') {
    throw new ConfigValidationError('请选择 Ollama 或 OpenAI 兼容接口。', 'embedding.provider');
  }
  // 正文只发到本机。限制为回环 IP，禁止重定向、URL 凭据和查询参数。
  const url = URL.parse(requireExactString(baseUrl, 'embedding.baseUrl'));
  if (!url || !['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || /[?#]/.test(baseUrl)) {
    throw new ConfigValidationError('请使用本机 127.0.0.1 或 [::1] 的服务地址，不含凭据、参数或片段。', 'embedding.baseUrl');
  }
  requireExactString(model, 'embedding.model');
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 16384) {
    throw new ConfigValidationError('向量维度应为 1 至 16384 的整数。', 'embedding.dimensions');
  }
  if (mode !== 'hybrid' && mode !== 'fulltext') throw new ConfigValidationError('检索方式无效。', 'embedding.mode');
  if (!Number.isSafeInteger(revision) || revision < 0) throw new ConfigValidationError('索引版本无效。', 'embedding.revision');
  return { provider, baseUrl: url.href.replace(/\/+$/, ''), model, dimensions, mode, revision };
}

function mergeConfig(input: Partial<AppConfig>): AppConfig {
  const base = defaultConfig();
  const baseAnswer = base.answer ?? DEFAULT_ANSWER;
  const mergedAnswer: AnswerConfig = {
    ...baseAnswer,
    ...(input.answer ?? {}),
    budget: { ...baseAnswer.budget, ...(input.answer?.budget ?? {}) },
  };
  // 兼容映射：显式 citationCheck 优先；否则 verifyCitations=true → strict，其余 → heuristic。
  mergedAnswer.citationCheck = input.answer?.citationCheck
    ?? (mergedAnswer.verifyCitations === true ? 'strict' : 'heuristic');
  return {
    openviking: validateOpenvikingSection({ ...base.openviking, ...(input.openviking ?? {}) }),
    server: validateServerSection({ ...base.server, ...(input.server ?? {}) }),
    gateway: validateGatewaySection({ ...base.gateway, ...(input.gateway ?? {}) }),
    ...(input.embedding && { embedding: validateEmbedding(input.embedding) }),
    llm: validateLlmSection({ ...(base.llm ?? DEFAULT_LLM), ...(input.llm ?? {}) }),
    answer: validateAnswerSection(mergedAnswer),
    // sources/defaultProject 缺省不落盘：保持旧配置语义（由 openviking 派生）；
    // 元素保持原样（含 null/非法 enabled），交给 resolveSources/validateSources fail fast。
    ...(Array.isArray(input.sources) ? { sources: [...input.sources] } : {}),
    ...(typeof input.defaultProject === 'string' ? { defaultProject: input.defaultProject } : {}),
    // memoryTools/federation 缺省不落盘；元素保持原样，交给 resolveMemoryTools fail fast。
    ...(Array.isArray(input.memoryTools) ? { memoryTools: [...input.memoryTools] } : {}),
    ...(isPlainObject(input.federation) ? { federation: { ...input.federation } as FederationConfig } : {}),
  };
}

/**
 * **唯一配置校验入口**：`loadConfig` 与 settings 写路径都调用它。
 * `raw` 是 `JSON.parse` 结果或 patch 合并后的原始文档；返回完整有效配置（含默认值物化）。
 * 失败抛 `ConfigValidationError`（message 与历史 `loadConfig` 逐字一致）。
 */
export function parseConfig(raw: unknown): AppConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigValidationError('配置需为 JSON 对象', '');
  }
  const input = raw as Partial<AppConfig>;
  // 已知段必须是对象：否则 spread 会静默丢弃，导致“写入成功但加载回默认值”（审查 I-2）。
  assertSectionObjects(raw as Record<string, unknown>);
  // 类型错误的 sources/defaultProject 不能先被 merge 静默丢弃：fail fast（设计 §2）。
  if (input.sources !== undefined && !Array.isArray(input.sources)) {
    throw new ConfigValidationError('配置 sources 需为数组', 'sources');
  }
  if (input.defaultProject !== undefined && typeof input.defaultProject !== 'string') {
    throw new ConfigValidationError('配置 defaultProject 需为字符串', 'defaultProject');
  }
  // memoryTools/federation 类型错误同样不能先被 merge 静默丢弃。
  if (input.memoryTools !== undefined && !Array.isArray(input.memoryTools)) {
    throw new ConfigValidationError('配置 memoryTools 需为数组', 'memoryTools');
  }
  if (input.federation !== undefined && !isPlainObject(input.federation)) {
    throw new ConfigValidationError('配置 federation 需为对象', 'federation');
  }
  const config = mergeConfig(input);
  // fail fast：非法 sources / defaultProject / memoryTools 在加载期报错，而不是等检索时静默空结果。
  resolveDefaultProject(config, resolveSources(config));
  resolveMemoryTools(config);
  return config;
}

export function loadConfig(file = configPath()): AppConfig {
  if (!existsSync(file)) return defaultConfig();
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  return parseConfig(raw);
}

/**
 * 保存配置：**唯一写路径** = 备份（settings 服务负责）+ 同目录临时文件 + fsync + rename。
 * `config.ts` 只保留原子写实现（不再有第二条 `writeFileSync` 路径）；目录由原子写自动创建。
 */
export function saveConfig(
  config: AppConfig,
  file = configPath(),
  options: { fs?: FileOps; timers?: TimerApi } = {},
): void {
  writeConfigAtomic(file, serializeConfig(config), options);
}

/**
 * init 落盘的默认配置：省略 citationCheck，让 mergeConfig 按 verifyCitations 推导。
 * 否则新配置会显式写死 'heuristic'，用户之后只改 verifyCitations=true 不会映射为 strict。
 */
function initConfigPayload(): AppConfig {
  const config = defaultConfig();
  if (config.answer) delete (config.answer as Partial<AnswerConfig>).citationCheck;
  return config;
}

/** 首次运行创建默认配置；已存在则不动。 */
export function initConfig(file = configPath()): { created: boolean; path: string } {
  if (existsSync(file)) return { created: false, path: file };
  saveConfig(initConfigPayload(), file);
  return { created: true, path: file };
}
