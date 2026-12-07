import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type {
  AnswerConfig,
  AppConfig,
  FederationConfig,
  GatewayConfig,
  KbSourceConfig,
  LlmConfig,
  MemoryToolConfig,
  MemoryTransport,
  SourceScope,
} from './types.js';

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
  // 实测 unit rerank 未显示稳定增益（见 eval 报告），默认关闭；需要时显式调大。
  unitWeight: 0,
  // 实测图扩散在 80 条上拖低 sectionRecall/MRR，默认关闭；graph build 后可显式开启实验。
  graphWeight: 0,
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
};

const DEFAULT_ANSWER: AnswerConfig = {
  mode: 'auto',
  candidateTopK: 15,
  timeoutMs: 30_000,
  // 默认不额外调 LLM 校验 citation（+2~4s）；strict 模式可开。
  verifyCitations: false,
  // 默认启发式：纯词面校验，不产生 LLM 延迟；strict 才调 verifier。
  citationCheck: 'heuristic',
  // 启发式覆盖率下限：0.45 在 product-answer/auto2 抽检上约 80% precision（见 M1.1 Task A 报告）。
  citationMinSupport: 0.45,
  // strict 三档分流：覆盖率 ≥0.8 直接保留，不再调 verifier。
  citationKeepSupport: 0.8,
  // 默认开启通用 answerability：top1 lexical/score 双阈值，低于阈值直接弃权。
  answerability: 'heuristic',
  // 阈值由 20 条负样本 / 74 条旧正样本 / 10 条新多跳正样本的 top15 检索结果校准
  // （负样本弃权 18/20，旧正样本 0 误杀，新多跳 0 误杀；见 M1.1 Task D 报告）。
  answerabilityMinLexical: 0.045,
  answerabilityMinScore: 0.355,
  // M1.1b E2 实验后默认：单 section 2400（多跳 judge 覆盖 0.490→0.570，旧 80 0.610→0.582）。
  sectionTextLimit: 2_400,
  // 单次 prompt（不含 system 段）输入总字符硬护栏：15×(2400+headers) 约 36k，取 40000 留余量。
  promptCharLimit: 40_000,
  // 答案总字符预算；E2 定为 900；超预算时 parse 会把最后一条点按剩余预算截断。
  maxAnswerChars: 900,
  // 自条件化多跳指令由模型自行判断是否适用，不写代码分类器。
  multiHopPrompt: true,
  budget: {
    maxToolCalls: 6,
    maxSearchCalls: 4,
    maxExpandCalls: 2,
  },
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
    throw new Error('配置 sources 需为数组');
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

/** 校验并规范化显式 sources：id 唯一、(baseUrl,kbUri) 唯一、字段非空、scope 枚举。 */
export function validateSources(input: readonly KbSourceConfig[]): KbSourceConfig[] {
  const ids = new Set<string>();
  const endpoints = new Set<string>();
  return input.map((raw, index) => {
    const label = `sources[${index}]`;
    if (typeof raw !== 'object' || raw === null) throw new Error(`配置 ${label} 非法：应为对象`);
    const id = requireString(raw.id, `${label}.id`);
    const baseUrl = requireString(raw.baseUrl, `${label}.baseUrl`);
    const kbUri = requireString(raw.kbUri, `${label}.kbUri`);
    const project = requireString(raw.project, `${label}.project`);
    const scope = raw.scope;
    if (scope !== 'project' && scope !== 'global') {
      throw new Error(`配置 ${label}.scope 需为 project/global，实际: ${String(scope)}`);
    }
    const enabled = raw.enabled === undefined ? true : raw.enabled;
    if (typeof enabled !== 'boolean') throw new Error(`配置 ${label}.enabled 需为布尔值`);
    if (ids.has(id)) throw new Error(`配置 sources 存在重复 id: ${id}`);
    ids.add(id);
    // baseUrl 尾斜杠不影响指向同一个 KB，比较前归一化。
    const endpoint = `${baseUrl.replace(/\/+$/, '')}\u0000${kbUri}`;
    if (endpoints.has(endpoint)) {
      throw new Error(`配置 sources 存在重复 KB（baseUrl+kbUri）: ${baseUrl} ${kbUri}`);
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
    throw new Error('配置 federation 需为对象');
  }
  const rawTools = config.memoryTools;
  if (rawTools !== undefined && !Array.isArray(rawTools)) {
    throw new Error('配置 memoryTools 需为数组');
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
  if (!Array.isArray(input)) throw new Error('配置 memoryTools 需为数组');
  const ids = new Set<string>();
  return input.map((raw, index) => {
    const label = `memoryTools[${index}]`;
    if (!isPlainObject(raw)) throw new Error(`配置 ${label} 非法：应为对象`);
    const id = requireString(raw.id, `${label}.id`);
    if (ids.has(id)) throw new Error(`配置 memoryTools 存在重复 id: ${id}`);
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
      if (url === undefined) throw new Error(`配置 ${label}.url 不能为空`);
      if (command !== undefined) throw new Error(`配置 ${label} transport=http 时不能提供 command`);
      if (raw.args !== undefined) throw new Error(`配置 ${label} transport=http 时不能提供 args`);
      if (raw.env !== undefined) throw new Error(`配置 ${label} transport=http 时不能提供 env`);
      if (raw.tool !== undefined) {
        throw new Error(`配置 ${label} transport=http 时不能提供 tool`);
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
      throw new Error(`配置 ${label} transport=mcp 时不能同时提供 url 和 command`);
    }
    if (url === undefined && command === undefined) {
      throw new Error(`配置 ${label} transport=mcp 时需提供 url 或 command（二选一）`);
    }
    if (scoreThreshold !== undefined) {
      throw new Error(`配置 ${label} transport=mcp 时不能提供 scoreThreshold`);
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
    throw new Error('配置 defaultProject 需为字符串');
  }
  const explicit = typeof rawDefault === 'string' ? rawDefault.trim() : '';
  if (explicit) {
    if (!projectSources.some((source) => source.project === explicit)) {
      const available = projectSources.map((source) => source.project).join(', ');
      throw new Error(
        `配置 defaultProject='${explicit}' 不匹配任何 enabled project source（可用: ${available || '无'}）`,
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
    throw new Error(`配置 ${label} 不能为空`);
  }
  return value.trim();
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
  if (typeof value !== 'boolean') throw new Error(`配置 ${label} 需为布尔值`);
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
    throw new Error(`配置 ${label} 需为 ${min}..${max} 的整数`);
  }
  if (value < min || value > max) {
    throw new Error(`配置 ${label} 需为 ${min}..${max} 的整数，实际: ${value}`);
  }
  return value;
}

function optionalIntAtLeast(value: unknown, label: string, min: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(`配置 ${label} 需为 >= ${min} 的整数`);
  }
  return value;
}

function optionalNumberInRange(value: unknown, label: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`配置 ${label} 需为 ${min}..${max} 的数值`);
  }
  return value;
}

function optionalStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`配置 ${label} 需为 string[]`);
  }
  return [...value];
}

/** 环境变量 / 请求头映射：键非空、值为字符串（保留原值，不 trim）。 */
function optionalStringRecord(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new Error(`配置 ${label} 需为字符串映射`);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key.trim() === '' || typeof item !== 'string') {
      throw new Error(`配置 ${label} 需为字符串映射`);
    }
    out[key] = item;
  }
  return out;
}

/** scopeMap：project → targetUri 的非空字符串映射（两端 trim）。 */
function optionalScopeMap(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const message = `配置 ${label} 需为 project→targetUri 的字符串映射`;
  if (!isPlainObject(value)) throw new Error(message);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') throw new Error(message);
    const project = key.trim();
    const targetUri = item.trim();
    if (project === '' || targetUri === '') throw new Error(message);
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
function assertUrlHasNoCredentials(value: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return;
  }
  if (parsed.username === '' && parsed.password === '') return;
  const redacted = `${parsed.protocol}//***@${parsed.host}${parsed.pathname}`;
  throw new Error(
    `配置 ${label} 不能包含 URL 凭据（userinfo），请改用 apiKeyEnv/环境变量鉴权：${redacted}`,
  );
}

function memoryTransportOf(value: unknown, label: string): MemoryTransport {
  const transport = value === undefined ? 'http' : value;
  if (transport !== 'http' && transport !== 'mcp') {
    throw new Error(`配置 ${label} 需为 http/mcp，实际: ${String(value)}`);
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
    openviking: { ...base.openviking, ...(input.openviking ?? {}) },
    server: { ...base.server, ...(input.server ?? {}) },
    gateway: { ...base.gateway, ...(input.gateway ?? {}) },
    llm: { ...(base.llm ?? DEFAULT_LLM), ...(input.llm ?? {}) },
    answer: mergedAnswer,
    // sources/defaultProject 缺省不落盘：保持旧配置语义（由 openviking 派生）；
    // 元素保持原样（含 null/非法 enabled），交给 resolveSources/validateSources fail fast。
    ...(Array.isArray(input.sources) ? { sources: [...input.sources] } : {}),
    ...(typeof input.defaultProject === 'string' ? { defaultProject: input.defaultProject } : {}),
    // memoryTools/federation 缺省不落盘；元素保持原样，交给 resolveMemoryTools fail fast。
    ...(Array.isArray(input.memoryTools) ? { memoryTools: [...input.memoryTools] } : {}),
    ...(isPlainObject(input.federation) ? { federation: { ...input.federation } as FederationConfig } : {}),
  };
}

export function loadConfig(file = configPath()): AppConfig {
  if (!existsSync(file)) return defaultConfig();
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<AppConfig>;
  // 类型错误的 sources/defaultProject 不能先被 merge 静默丢弃：fail fast（设计 §2）。
  if (raw.sources !== undefined && !Array.isArray(raw.sources)) {
    throw new Error('配置 sources 需为数组');
  }
  if (raw.defaultProject !== undefined && typeof raw.defaultProject !== 'string') {
    throw new Error('配置 defaultProject 需为字符串');
  }
  // memoryTools/federation 类型错误同样不能先被 merge 静默丢弃。
  if (raw.memoryTools !== undefined && !Array.isArray(raw.memoryTools)) {
    throw new Error('配置 memoryTools 需为数组');
  }
  if (raw.federation !== undefined && !isPlainObject(raw.federation)) {
    throw new Error('配置 federation 需为对象');
  }
  const config = mergeConfig(raw);
  // fail fast：非法 sources / defaultProject / memoryTools 在加载期报错，而不是等检索时静默空结果。
  resolveDefaultProject(config, resolveSources(config));
  resolveMemoryTools(config);
  return config;
}

export function saveConfig(config: AppConfig, file = configPath()): void {
  ensureDataDir();
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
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
