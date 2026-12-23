/**
 * OpenViking 源设置门面（spec §5 / 决策 D8：HTTP 路由归 T5，本文件只提供 view/save/test/rebuild）。
 *
 * 事务边界（全部复用 T2 的唯一写入口 `createSettingsService.apply`，不存在第二套热应用路径）：
 *   预检（`sources-validate.ts`，字段级 collect-all）→ `settings.apply(patch)` →
 *     ├─ `assembleComponents(next)` 用**新 sources** 重建 Gateway（`settings.apply` 自带，E9 唯一装配点）；
 *     ├─ 备份 / 原子写 / 读回校验；
 *     └─ swap → dispose 旧句柄（失败回滚保留旧 gateway，由 T2 保证）。
 *   保存**不碰** `index.db`：索引重建是独立入口 `rebuild()`（用户显式点按钮）。
 *
 * 存储形态（spec §5 存储形态 + Q2/Q3 裁决）：
 * - 单源：只写 `openviking.{baseUrl,kbUri,project}`，并**删掉** `sources`/`defaultProject` 键（否则旧
 *   `defaultProject` 与新派生源 project 不匹配会让 `parseConfig` 直接抛错）；
 * - 多源：整段写 `sources[]` + 可选 `defaultProject`，**保留** `openviking` 原值（`mergeConfig` 每次都用
 *   缺省值物化它，删了只会造成「文件没有、视图有」的漂移；且它是 multi→single 的回退目标）。
 *
 * 安全（S7/E10）：视图 `baseUrl` 一律脱敏；错误消息不回显凭据；测试连接不落盘。
 */
import type { AppConfig, KbSourceConfig } from '../types.js';
import { resolveDefaultProject, resolveSources } from '../config.js';
import { rebuildIndexForSources } from '../index/build.js';
import type { RebuildProgress, RebuildSourceOutcome, RebuildSourcesResult } from '../index/build.js';
import type { IndexStore } from '../index/store.js';
import { probeOpenVikingSource, PROBE_DEFAULT_TIMEOUT_MS } from '../kb/openviking.js';
import { MARKDOWN_URL, MarkdownClient, validateMarkdownRoot } from '../kb/markdown.js';
import type { OpenVikingProbeResult } from '../kb/openviking.js';
import { redactTextUserinfo, redactUrlUserinfo } from './diff.js';
import { SettingsError, toSettingsError } from './errors.js';
import type { RebuildMonitor, RebuildRun } from './rebuild-monitor.js';
import { checkBaseUrl, endpointKey, projectChoices, requireTextField, validateSourceList } from './sources-validate.js';
import type { ApplySettingsResult, FieldError, SettingsPatch } from './types.js';

export type SourcesMode = 'single' | 'multi';

/** `openviking` 段的三值（旧单源口径）。 */
export interface SourcesOpenViking {
  baseUrl: string;
  kbUri: string;
  project: string;
}

/**
 * `PUT /api/settings/sources` 的请求体（**整段语义**，Q4）：
 * `mode` 决定写哪些键；`sources[]` 整体替换；`defaultProject: null`/省略 = 删除该键。
 */
export interface SourcesSaveInput {
  mode: SourcesMode;
  /** single：必填三字段；multi：可选（给了才一并写，未给保留 legacy 原值）。 */
  openviking?: Partial<SourcesOpenViking>;
  /** multi：必填且非空（整体替换）；single：必须缺省或空数组。 */
  sources?: readonly unknown[];
  /** multi：字符串 = 写入；null/省略 = 删除该键。single：不接受（400）。 */
  defaultProject?: string | null;
  /** 乐观锁：`view.digest`。不匹配 → `ECONFLICT`（T2 语义透传）。 */
  expectedDigest?: string;
}

export interface SourcesIndexEntry {
  id: string;
  /** 配置里是否 enabled（孤儿行恒 false）。 */
  enabled: boolean;
  /** 是否出现在当前配置的 sources 里（false = 索引里的孤儿行，待清理）。 */
  configured: boolean;
  /** `index.db` 里是否有该 source 的行。 */
  indexed: boolean;
  documents: number;
  sections: number;
}

export interface SourcesView {
  mode: SourcesMode;
  /** legacy 单源值（single 即生效值；multi 时保留但不再参与检索）。`baseUrl` 已脱敏。 */
  openviking: SourcesOpenViking;
  /** 生效 source 列表（single = 派生的 `default` 源，只读展示）。`baseUrl` 已脱敏。 */
  sources: KbSourceConfig[];
  defaultProject?: string;
  index: {
    built: boolean;
    total: { documents: number; sections: number };
    bySource: SourcesIndexEntry[];
  };
  /** 生效版本摘要，可原样回传 `expectedDigest` 做乐观锁。 */
  digest: string;
  /** 派生告警（如「没有 enabled project source」）；不含密钥/凭据。 */
  warnings: string[];
}

export interface SourcesSaveResult extends Omit<ApplySettingsResult, 'requiresRestart'> {
  /** 生效 source 的 (id,baseUrl,kbUri,project)/启停形态是否变了 → 建议重建索引（见真值表）。 */
  requiresIndexRebuild: boolean;
  /** 落盘后的最新视图（省掉页面再 GET 一次）。 */
  view: SourcesView;
}

export interface SourcesTestInput {
  /** 保存前测试：直接给值（此时 `id` 可省）。与 `sourceId` 二选一。 */
  source?: { baseUrl?: unknown; kbUri?: unknown };
  /** 已生效配置里的 id（与 `source` 二选一）。 */
  sourceId?: string;
  /** 缺省 5000ms（`PROBE_DEFAULT_TIMEOUT_MS`）。 */
  timeoutMs?: number;
}

export interface SourcesTestResult {
  ok: boolean;
  latencyMs: number;
  /** 被测地址的 `协议//host[:port]`（绝不含 userinfo/路径）。 */
  baseUrl: string;
  kbUri: string;
  /** `/health` 的 `status` 字段（若有）。 */
  health?: string;
  kbReachable: boolean;
  /** 可读失败原因（≤200 字符、已脱敏）。 */
  error?: string;
}

export interface SourcesRebuildOptions {
  /** 只重建该 source（不 prune）；必须存在于配置且 enabled。 */
  sourceId?: string;
  concurrency?: number;
  onProgress?: (progress: RebuildProgress) => void;
}

export interface SourcesRebuildResult extends RebuildSourcesResult {
  /** 本次是否新建了 `index.db`（启动时没有库）。 */
  created: boolean;
  elapsedMs: number;
  /** 重建后**当前句柄**是否已带 index（false = 章节富化要等下一次热应用/重启）。 */
  sectionsVisible: boolean;
}

export type SourcesRebuildErrorCode = 'EBUSY' | 'EINDEX';

/** 重建的基础设施错误（并发/开库/写库）；输入与状态错误一律用 T2 的 `SettingsError`。 */
export class SourcesRebuildError extends Error {
  readonly code: SourcesRebuildErrorCode;
  readonly fields: readonly FieldError[];

  constructor(
    message: string,
    options: { code: SourcesRebuildErrorCode; fields?: readonly FieldError[]; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SourcesRebuildError';
    this.code = options.code;
    this.fields = options.fields ?? [];
  }
}

/** 门面依赖的最小 settings 能力（结构化，便于用假实现做单测）。 */
export interface SourcesSettingsTarget {
  config(): AppConfig;
  apply(
    patch: SettingsPatch,
    options?: { reason?: string; expectedDigest?: string },
  ): Promise<ApplySettingsResult>;
  /** 磁盘文档快照（`view.digest` 的乐观锁来源）；假实现可省略。 */
  snapshot?(): { digest: string; invalid?: readonly { message: string }[] };
}

/** 索引句柄面（`service/index-store.ts` 的 `IndexStoreHandle` 结构化兼容）。 */
export interface SourcesIndexTarget {
  current(): IndexStore | undefined;
  ensure(): IndexStore;
}

export interface SourcesSettingsDeps {
  settings: SourcesSettingsTarget;
  index: SourcesIndexTarget;
  /** 当前句柄是否已绑定 index（service 注入 `() => components.current().sectionsBound`）。 */
  sectionsActive?: () => boolean;
  refreshRuntime?: () => Promise<void>;
  retryVectors?: () => void;
  /** 缺省 `probeOpenVikingSource`。 */
  probe?: (input: {
    baseUrl: string;
    kbUri: string;
    timeoutMs?: number;
  }) => Promise<OpenVikingProbeResult>;
  /** 缺省 `Date.now`。 */
  now?: () => number;
  /** P3：重建进度/历史记录器；缺省 = 不记录（行为与 P2 完全一致）。 */
  rebuildMonitor?: RebuildMonitor;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

export interface SourcesSettings {
  view(): SourcesView;
  save(input: SourcesSaveInput): Promise<SourcesSaveResult>;
  test(input: SourcesTestInput): Promise<SourcesTestResult>;
  rebuild(options?: SourcesRebuildOptions): Promise<SourcesRebuildResult>;
}

const SAVE_KEYS = new Set(['mode', 'openviking', 'sources', 'defaultProject', 'expectedDigest']);
const TEST_KEYS = new Set(['source', 'sourceId', 'timeoutMs']);
const OPENVIKING_KEYS = new Set(['baseUrl', 'kbUri', 'project']);
const MIN_TEST_TIMEOUT_MS = 100;
const MAX_TEST_TIMEOUT_MS = 60_000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function invalid(message: string, fields: readonly FieldError[]): SettingsError {
  return new SettingsError(message, { code: 'EINVALID', fields });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 视图/索引状态的 `baseUrl` 一律脱敏（`config-store` 的 digest 不动磁盘）。 */
function redacted(source: KbSourceConfig): KbSourceConfig {
  return { ...source, baseUrl: redactUrlUserinfo(source.baseUrl) };
}

/**
 * 配置非法时的展示兜底：把**磁盘上写了什么**如实展示（已脱敏），而不是假装「没有源」。
 * 仅在 `resolveSources()` 抛错时使用；删除/新增等编辑动作仍会被真实校验拒绝。
 */
function displayFallbackSources(config: AppConfig): KbSourceConfig[] {
  const raw = config.sources;
  if (Array.isArray(raw) && raw.length > 0) {
    const out: KbSourceConfig[] = [];
    for (let index = 0; index < raw.length; index += 1) {
      const entry: unknown = raw[index];
      if (!isPlainObject(entry)) continue;
      out.push({
        id: asText(entry.id) ?? `source${index}`,
        baseUrl: asText(entry.baseUrl) ?? '',
        kbUri: asText(entry.kbUri) ?? '',
        project: asText(entry.project) ?? '',
        scope: entry.scope === 'global' ? 'global' : 'project',
        enabled: entry.enabled !== false,
      });
    }
    return out;
  }
  const legacy = config.openviking as Partial<SourcesOpenViking> | undefined;
  return [{
    id: 'default',
    baseUrl: asText(legacy?.baseUrl) ?? '',
    kbUri: asText(legacy?.kbUri) ?? '',
    project: asText(legacy?.project) ?? '',
    scope: 'project',
    enabled: true,
  }];
}

/** source 形态快照：`indexShapeChanged` 用的最小信息（解析失败 → invalid）。 */
interface SourceShape {
  byId: Map<string, KbSourceConfig>;
  valid: boolean;
}

function sourceShapeOf(config: AppConfig): SourceShape {
  try {
    const sources = resolveSources(config);
    return { byId: new Map(sources.map((source) => [source.id, source])), valid: true };
  } catch {
    return { byId: new Map(), valid: false };
  }
}

/**
 * 保存后是否需要重建索引（真值表见 `.tmp/m2/reports/t4-plan.md` §4.4）：
 * 新增/删除/id 变更/baseUrl/kbUri/project 变更/enabled false→true → true；
 * enabled true→false、scope、defaultProject 变更 → false（行保留，只是不再被查询）。
 */
function indexShapeChanged(previous: AppConfig, next: AppConfig): boolean {
  const before = sourceShapeOf(previous);
  const after = sourceShapeOf(next);
  if (!before.valid || !after.valid) return true; // 解析不了 → 保守提示重建
  for (const id of before.byId.keys()) {
    if (!after.byId.has(id)) return true; // 删除 source：旧行成孤儿，只能靠 prune 清
  }
  for (const [id, source] of after.byId) {
    const old = before.byId.get(id);
    if (old === undefined) return true; // 新增 source（改 id 等价于删 + 增）
    if (endpointKey(old.baseUrl) !== endpointKey(source.baseUrl) || old.kbUri !== source.kbUri) return true;
    if (old.project !== source.project) return true;
    if (!old.enabled && source.enabled) return true;
  }
  return false;
}

/** 索引库错误 → 可读中文（跨进程并发时 SQLite 会 busy_timeout 5s 后抛 SQLITE_BUSY）。 */
function describeIndexError(error: unknown): string {
  const message = redactTextUserinfo(messageOf(error));
  if (/SQLITE_BUSY|database is locked/i.test(message)) {
    return '索引数据库被其它进程占用（SQLITE_BUSY）。请稍后重试；重建期间不要并行触发索引重建（管理页「重建索引」或内部 `node dist/src/cli.js index`）。';
  }
  return message;
}

/** 校验 `openviking` 段里出现的键（单源要求三字段齐全；多源只校验给了的）。 */
function collectOpenvikingFields(
  raw: unknown,
  options: { requireAll: boolean },
  errors: FieldError[],
): Partial<SourcesOpenViking> | undefined {
  if (!isPlainObject(raw)) {
    errors.push({
      path: 'openviking',
      message: options.requireAll
        ? 'openviking 需为对象（baseUrl/kbUri/project）'
        : 'openviking 需为对象',
    });
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!OPENVIKING_KEYS.has(key)) {
      errors.push({ path: `openviking.${key}`, message: `未知字段：openviking.${key}` });
    }
  }
  const fields: Partial<SourcesOpenViking> = {};
  const baseUrl = checkBaseUrl(raw.baseUrl, 'openviking.baseUrl');
  if (!baseUrl.ok) {
    if (options.requireAll || raw.baseUrl !== undefined) errors.push(baseUrl.error);
  } else {
    fields.baseUrl = baseUrl.value;
  }
  for (const key of ['kbUri', 'project'] as const) {
    const value = raw[key];
    if (!options.requireAll && value === undefined) continue;
    const checked = requireTextField(value, `openviking.${key}`);
    if (!checked.ok) errors.push(checked.error);
    else fields[key] = checked.value;
  }
  return fields;
}

/** 单源 patch：写 `openviking.*`，**删** `sources`/`defaultProject`（Q2/Q3）。 */
function buildSinglePatch(raw: Record<string, unknown>): SettingsPatch {
  const errors: FieldError[] = [];
  if (raw.sources !== undefined && raw.sources !== null) {
    if (!Array.isArray(raw.sources)) {
      errors.push({ path: 'sources', message: 'sources 需为数组' });
    } else if (raw.sources.length > 0) {
      errors.push({
        path: 'sources',
        message: '单源模式不接受 sources 列表；切换到多源请传 mode=multi',
      });
    }
  }
  if (raw.defaultProject !== undefined && raw.defaultProject !== null) {
    errors.push({
      path: 'defaultProject',
      message: '单源模式不接受 defaultProject；项目由 openviking.project 决定',
    });
  }
  const fields = collectOpenvikingFields(raw.openviking, { requireAll: true }, errors);
  if (errors.length > 0) throw invalid('配置保存失败：源配置校验未通过。', errors);
  return { sections: { openviking: fields ?? {}, sources: null, defaultProject: null } };
}

/** 多源 patch：整段替换 `sources[]` + 可选 `defaultProject`；`openviking` 只在给了时写（保留 legacy）。 */
function buildMultiPatch(raw: Record<string, unknown>): SettingsPatch {
  const errors: FieldError[] = [];
  let sources: KbSourceConfig[] = [];
  if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
    errors.push({ path: 'sources', message: '多源模式必须提供非空 sources 数组' });
  } else {
    // 写入路径拒绝未知字段（防 `enabledd` 这类拼写被静默忽略）；读取路径保持宽松（E3 兼容）。
    const checked = validateSourceList(raw.sources, 'sources', { rejectUnknownFields: true });
    if (checked.errors.length > 0) errors.push(...checked.errors);
    sources = checked.sources;
  }

  let openviking: Partial<SourcesOpenViking> | undefined;
  if (raw.openviking !== undefined && raw.openviking !== null) {
    openviking = collectOpenvikingFields(raw.openviking, { requireAll: false }, errors);
  }

  let defaultProject: string | null = null;
  if (raw.defaultProject !== undefined && raw.defaultProject !== null) {
    const explicit = asText(raw.defaultProject);
    if (explicit === undefined) {
      errors.push({ path: 'defaultProject', message: 'defaultProject 需为非空字符串；删除该键请传 null' });
    } else {
      defaultProject = explicit;
    }
  }

  // defaultProject 必须匹配某个 enabled 且 scope=project 的 source（spec §5 校验）。
  if (defaultProject !== null && sources.length > 0) {
    const choices = projectChoices(sources);
    if (!choices.includes(defaultProject)) {
      errors.push({
        path: 'defaultProject',
        message: `defaultProject='${defaultProject}' 不匹配任何启用的 project 类型 source（可用: ${choices.join(', ') || '无'}）`,
      });
    }
  }

  if (errors.length > 0) throw invalid('配置保存失败：源配置校验未通过。', errors);
  return {
    sections: {
      sources,
      defaultProject,
      ...(openviking === undefined ? {} : { openviking }),
    },
  };
}

/** 按重建时的规则只读枚举，不读正文、不写索引、不把系统错误中的本机路径回传。 */
async function probeDirectory(kbUri: string, timeoutMs = PROBE_DEFAULT_TIMEOUT_MS): Promise<OpenVikingProbeResult> {
  const invalidRoot = validateMarkdownRoot(kbUri);
  if (invalidRoot) throw invalid('测试连接失败：目录校验未通过。', [{ path: 'source.kbUri', message: invalidRoot }]);
  const started = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let error: string | undefined;
  try {
    const client = new MarkdownClient({ id: 'probe', baseUrl: MARKDOWN_URL, kbUri });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('timeout'));
      }, timeoutMs);
    });
    const files = await Promise.race([client.listFiles(controller.signal), timeout]);
    if (!files.length) error = '目录中没有可索引的 .md 文件';
  } catch {
    error = controller.signal.aborted
      ? '扫描本地目录超时，请选择更小的目录'
      : '无法扫描 Markdown 目录，请检查路径、权限、符号链接和文件大小（单文件上限 8 MiB）';
  } finally {
    clearTimeout(timer);
  }
  return { ok: !error, kbReachable: !error, latencyMs: Date.now() - started, origin: MARKDOWN_URL, error };
}

/** 创建知识源设置门面（`ServiceHandle.sources` 的实现）。 */
export function createSourcesSettings(deps: SourcesSettingsDeps): SourcesSettings {
  const { settings, index } = deps;
  const probe = deps.probe ?? probeOpenVikingSource;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  const errorLog = deps.error ?? (() => undefined);
  /** 重建互斥（进程内）：第二个并发重建立刻 EBUSY，不排队（长任务排队只会让对方超时）。 */
  let rebuildInFlight = false;

  const safeError = (line: string): void => {
    try {
      errorLog(line);
    } catch {
      // 日志通道异常不得影响事务状态。
    }
  };

  const view = (): SourcesView => {
    const config: AppConfig = settings.config();
    const warnings: string[] = [];
    const rawSources = config.sources;
    const mode: SourcesMode = Array.isArray(rawSources) && rawSources.length > 0 ? 'multi' : 'single';

    let resolved: KbSourceConfig[];
    try {
      resolved = resolveSources(config);
    } catch (error) {
      warnings.push(`配置无效：${redactTextUserinfo(messageOf(error))}`);
      resolved = displayFallbackSources(config);
    }

    let defaultProject: string | undefined;
    try {
      const derived = resolveDefaultProject(config, resolved);
      if (derived.warning !== undefined) warnings.push(derived.warning);
      defaultProject = derived.project;
    } catch (error) {
      warnings.push(`defaultProject 无效：${redactTextUserinfo(messageOf(error))}`);
    }

    if (mode === 'multi') {
      warnings.push('多源模式已启用：openviking.* 仅作兼容保留，不参与检索');
    }

    let built = false;
    let total = { documents: 0, sections: 0 };
    let rows: Array<{ sourceId: string; documents: number; sections: number }> = [];
    let store: IndexStore | undefined;
    try {
      // `current()` 会打开 index.db：库损坏时构造抛错（审查 F4 实测），视图必须降级而不是 500。
      store = index.current();
    } catch (error) {
      warnings.push(`索引状态不可读：${redactTextUserinfo(messageOf(error))}`);
      store = undefined;
    }
    if (store !== undefined) {
      try {
        total = store.counts();
        rows = store.countsBySource();
        built = true;
      } catch (error) {
        warnings.push(`索引状态不可读：${redactTextUserinfo(messageOf(error))}`);
      }
    }

    const countsById = new Map(rows.map((row) => [row.sourceId, row]));
    const bySource: SourcesIndexEntry[] = [];
    for (const source of resolved) {
      const row = countsById.get(source.id);
      countsById.delete(source.id);
      bySource.push({
        id: source.id,
        enabled: source.enabled,
        configured: true,
        indexed: row !== undefined,
        documents: row?.documents ?? 0,
        sections: row?.sections ?? 0,
      });
    }
    // 索引里存在但配置已删除的行（孤儿）：如实展示，提示「待清理」（重建成功即被 prune）。
    for (const [id, row] of countsById) {
      bySource.push({
        id,
        enabled: false,
        configured: false,
        indexed: true,
        documents: row.documents,
        sections: row.sections,
      });
    }

    let digest = '';
    try {
      const snapshot = settings.snapshot?.();
      digest = snapshot?.digest ?? '';
      for (const field of snapshot?.invalid ?? []) {
        if (field.message.includes('外部修改')) warnings.push(field.message);
      }
    } catch {
      digest = '';
    }

    const legacy = (config.openviking ?? {}) as Partial<SourcesOpenViking>;
    const viewSources = resolved.map(redacted);
    return {
      mode,
      openviking: {
        baseUrl: redactUrlUserinfo(asText(legacy.baseUrl) ?? ''),
        kbUri: asText(legacy.kbUri) ?? '',
        project: asText(legacy.project) ?? '',
      },
      sources: viewSources,
      ...(defaultProject === undefined ? {} : { defaultProject }),
      index: { built, total, bySource },
      digest,
      warnings,
    };
  };

  const save = async (input: SourcesSaveInput): Promise<SourcesSaveResult> => {
    if (!isPlainObject(input)) {
      throw invalid('配置保存失败：请求体需为对象。', [{ path: '', message: '请求体需为对象' }]);
    }
    const raw = input as unknown as Record<string, unknown>;
    const unknownKey = Object.keys(raw).find((key) => !SAVE_KEYS.has(key));
    if (unknownKey !== undefined) {
      throw invalid(`配置保存失败：未知字段 ${unknownKey}。`, [
        { path: unknownKey, message: `未知字段：${unknownKey}` },
      ]);
    }
    const mode = raw.mode;
    if (mode !== 'single' && mode !== 'multi') {
      throw invalid('配置保存失败：mode 需为 single/multi。', [
        { path: 'mode', message: `mode 需为 single/multi，实际: ${String(mode)}` },
      ]);
    }
    let expectedDigest: string | undefined;
    if (raw.expectedDigest !== undefined && raw.expectedDigest !== null) {
      const checked = asText(raw.expectedDigest);
      if (checked === undefined) {
        throw invalid('配置保存失败：expectedDigest 需为非空字符串。', [
          { path: 'expectedDigest', message: 'expectedDigest 需为非空字符串' },
        ]);
      }
      expectedDigest = checked;
    }

    const previous = settings.config();
    const patch = mode === 'single' ? buildSinglePatch(raw) : buildMultiPatch(raw);
    const result = await settings.apply(patch, {
      reason: 'sources',
      ...(expectedDigest === undefined ? {} : { expectedDigest }),
    });
    const next = settings.config();
    const requiresIndexRebuild = result.noop ? false : indexShapeChanged(previous, next);
    const nextView = view();
    log(
      `[settings] sources saved mode=${mode} changed=[${result.changed.join(',')}]`
        + ` requiresIndexRebuild=${String(requiresIndexRebuild)} noop=${String(result.noop)}`,
    );
    return {
      applied: result.applied,
      noop: result.noop,
      changed: result.changed,
      diff: result.diff,
      digest: result.digest,
      disposeTimedOut: result.disposeTimedOut,
      ...(result.disposeError === undefined ? {} : { disposeError: result.disposeError }),
      ...(result.backupPath === undefined ? {} : { backupPath: result.backupPath }),
      requiresIndexRebuild,
      view: nextView,
    };
  };

  const test = async (input: SourcesTestInput): Promise<SourcesTestResult> => {
    if (!isPlainObject(input)) {
      throw invalid('测试连接失败：请求体需为对象。', [{ path: '', message: '请求体需为对象' }]);
    }
    const raw = input as unknown as Record<string, unknown>;
    const unknownKey = Object.keys(raw).find((key) => !TEST_KEYS.has(key));
    if (unknownKey !== undefined) {
      throw invalid(`测试连接失败：未知字段 ${unknownKey}。`, [
        { path: unknownKey, message: `未知字段：${unknownKey}` },
      ]);
    }
    const hasSource = raw.source !== undefined && raw.source !== null;
    const hasSourceId = raw.sourceId !== undefined && raw.sourceId !== null;
    if (hasSource === hasSourceId) {
      throw invalid('测试连接失败：source 与 sourceId 必须二选一。', [
        {
          path: hasSource ? 'sourceId' : 'source',
          message: hasSource ? 'source 与 sourceId 不能同时提交' : '需要提供 source 或 sourceId',
        },
      ]);
    }

    let baseUrl: string;
    let kbUri: string;
    if (hasSource) {
      if (!isPlainObject(raw.source)) {
        throw invalid('测试连接失败：source 需为对象（baseUrl/kbUri）。', [
          { path: 'source', message: 'source 需为对象' },
        ]);
      }
      const errors: FieldError[] = [];
      const checkedBase = checkBaseUrl(raw.source.baseUrl, 'source.baseUrl');
      const checkedKb = requireTextField(raw.source.kbUri, 'source.kbUri');
      if (!checkedBase.ok) errors.push(checkedBase.error);
      if (!checkedKb.ok) errors.push(checkedKb.error);
      if (!checkedBase.ok || !checkedKb.ok) throw invalid('测试连接失败：源配置校验未通过。', errors);
      baseUrl = checkedBase.value;
      kbUri = checkedKb.value;
    } else {
      const id = asText(raw.sourceId);
      if (id === undefined) {
        throw invalid('测试连接失败：sourceId 需为非空字符串。', [
          { path: 'sourceId', message: 'sourceId 需为非空字符串' },
        ]);
      }
      let configured: KbSourceConfig[];
      try {
        configured = resolveSources(settings.config());
      } catch (error) {
        throw toSettingsError(error);
      }
      const found = configured.find((source) => source.id === id);
      if (found === undefined) {
        throw invalid(`测试连接失败：sourceId 不存在（${id}）。`, [
          { path: 'sourceId', message: `sourceId 不存在：${id}` },
        ]);
      }
      baseUrl = found.baseUrl;
      kbUri = found.kbUri;
    }

    let timeoutMs: number | undefined;
    if (raw.timeoutMs !== undefined && raw.timeoutMs !== null) {
      const value = raw.timeoutMs;
      if (
        typeof value !== 'number'
        || !Number.isInteger(value)
        || value < MIN_TEST_TIMEOUT_MS
        || value > MAX_TEST_TIMEOUT_MS
      ) {
        throw invalid('测试连接失败：timeoutMs 需为 100..60000 的整数。', [
          { path: 'timeoutMs', message: `timeoutMs 需为 ${MIN_TEST_TIMEOUT_MS}..${MAX_TEST_TIMEOUT_MS} 的整数` },
        ]);
      }
      timeoutMs = value;
    }

    const result = baseUrl === MARKDOWN_URL
      ? await probeDirectory(kbUri, timeoutMs)
      : await probe({ baseUrl, kbUri, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    log(`[settings] sources test ok=${String(result.ok)} origin=${result.origin} latencyMs=${result.latencyMs}`);
    return {
      ok: result.ok,
      latencyMs: result.latencyMs,
      baseUrl: result.origin,
      kbUri,
      kbReachable: result.kbReachable,
      ...(result.health === undefined ? {} : { health: result.health }),
      ...(result.error === undefined ? {} : { error: redactTextUserinfo(result.error) }),
    };
  };

  const rebuild = async (options: SourcesRebuildOptions = {}): Promise<SourcesRebuildResult> => {
    const config = settings.config();
    let sources: KbSourceConfig[];
    try {
      sources = resolveSources(config);
    } catch (error) {
      throw toSettingsError(error);
    }
    const enabled = sources.filter((source) => source.enabled);
    if (enabled.length === 0) {
      throw invalid('索引重建失败：配置没有启用的 source，未执行重建。', [
        { path: 'sources', message: '配置没有启用的 source' },
      ]);
    }
    const sourceId = options.sourceId;
    if (sourceId !== undefined && !enabled.some((source) => source.id === sourceId)) {
      throw invalid(`索引重建失败：sourceId 未知或未启用（${sourceId}）。`, [
        { path: 'sourceId', message: `sourceId 未知或未启用：${sourceId}` },
      ]);
    }
    if (rebuildInFlight) {
      throw new SourcesRebuildError('索引重建进行中：请等待当前重建完成后再试。', { code: 'EBUSY' });
    }
    rebuildInFlight = true;
    const started = now();
    // P3：监控是旁路观测——`run` 缺省时下面的 options 与 P2 逐键一致（行为守恒）。
    const targetCount = sourceId === undefined ? enabled.length : 1;
    // P3（审查 F6）：`begin` 必须在 `try` 的**第一行**——注入的 monitor 若抛错，也要经 catch/finally
    // 释放互斥，否则一次异常会让进程内后续所有 `rebuild()` 永久 EBUSY。
    let run: RebuildRun | undefined;
    try {
      run = deps.rebuildMonitor?.begin({
        startedAtMs: started,
        sourceId: sourceId ?? null,
        sourceCount: targetCount,
      });
      // 闭包里用 `const` 快照（`let run` 在回调里不被 TS 收窄）。
      const monitorRun = run;
      let hadStore: boolean;
      try {
        hadStore = index.current() !== undefined;
      } catch (error) {
        // 库损坏时 current() 直接抛（审查 F4）：映射成 EINDEX，而不是裸 Error。
        throw new SourcesRebuildError(`索引重建失败：无法打开索引数据库。原因：${describeIndexError(error)}`, {
          code: 'EINDEX',
          cause: error,
        });
      }
      let store: IndexStore;
      try {
        store = index.ensure();
      } catch (error) {
        throw new SourcesRebuildError(`索引重建失败：无法打开索引数据库。原因：${describeIndexError(error)}`, {
          code: 'EINDEX',
          cause: error,
        });
      }
      let result: RebuildSourcesResult;
      try {
        result = await rebuildIndexForSources({
          sources,
          store,
          ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
          ...(sourceId === undefined ? {} : { only: [sourceId] }),
          prune: sourceId === undefined,
          onSingleFailure: 'record',
          ...(monitorRun === undefined
            ? {}
            : {
              onSourceStart: (source: KbSourceConfig) => {
                monitorRun.sourceStart(source.id);
              },
              onSourceDone: (outcome: RebuildSourceOutcome) => {
                monitorRun.sourceDone(outcome);
              },
              onSourceFailed: (source: KbSourceConfig, error: unknown) => {
                monitorRun.sourceFailed(source.id, error);
              },
              onPruneStart: () => {
                monitorRun.pruning();
              },
            }),
          // 监控先更新，再交用户回调（用户回调抛错由 build 的 `safeCall` 吞掉）。
          ...(options.onProgress === undefined && monitorRun === undefined
            ? {}
            : {
              onProgress: (progress: RebuildProgress) => {
                monitorRun?.progress(progress);
                options.onProgress?.(progress);
              },
            }),
        });
      } catch (error) {
        safeError(`[settings] sources rebuild failed: ${redactTextUserinfo(messageOf(error))}`);
        throw new SourcesRebuildError(`索引重建失败：${describeIndexError(error)}`, {
          code: 'EINDEX',
          cause: error,
        });
      }
      const elapsedMs = Math.max(0, now() - started);
      if (result.ok && !deps.sectionsActive?.()) await deps.refreshRuntime?.();
      if (result.sources.some(source => source.retrievalMode === 'fulltext')) deps.retryVectors?.();
      const sectionsVisible = deps.sectionsActive?.() ?? false;
      log(
        `[settings] sources rebuild ok=${String(result.ok)} prune=${result.prune}`
          + ` sources=${String(result.enabledCount)} elapsedMs=${elapsedMs}`,
      );
      // P3（审查 F6）：监控回调异常**不得**把成功变成失败（R2 双保险）——本地吞掉，只记一行日志。
      try {
        run?.succeed(result, elapsedMs);
      } catch (monitorError) {
        safeError(`[settings] rebuild monitor failed: ${redactTextUserinfo(messageOf(monitorError))}`);
      }
      return { ...result, created: !hadStore, elapsedMs, sectionsVisible };
    } catch (error) {
      // 监控失败路径：只记录，绝不吞/改原异常（`fail` 抛错也不得替换原始 error）。
      try {
        run?.fail(error, Math.max(0, now() - started));
      } catch (monitorError) {
        safeError(`[settings] rebuild monitor failed: ${redactTextUserinfo(messageOf(monitorError))}`);
      }
      throw error;
    } finally {
      rebuildInFlight = false;
    }
  };

  return { view, save, test, rebuild };
}
