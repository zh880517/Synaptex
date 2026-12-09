/**
 * OpenViking「记忆查询开关」门面（Phase 2 P2，S2）。
 *
 * 载体（已核实，见 `.tmp/m2/reports/p2-plan.md` §1.1）：OpenViking 插件读的是**单个 JSON 文件**
 * `~/.openviking/ovcli.conf`（可被 `OPENVIKING_CLI_CONFIG_FILE` 覆盖），`plugin.dsh` 是其中的
 * per-harness 段。本模块只做三件事：
 *
 * 1. **只读视图**：解析 `plugin.dsh` > `plugin` > 插件默认值的四键，派生 `on/off/mixed`；
 *    永不写、永不建目录、永不删备份（`GET` 不能 500）。
 * 2. **写事务**（`apply`）：重读 → digest 乐观锁 → 白名单合并（只写 `plugin.dsh` 的四键）→
 *    写前备份 `<file>.bak-<UTC14>` → 同目录 tmp+rename 原子替换 → 读回校验 → 全量 diff 只允许
 *    四条路径变化 → 失败回滚。**`plugin.enabled`/`autoCapture`（采集）永不写**。
 * 3. **恢复**（`restore`）：把整份文件还原到某个备份（恢复前先备份当前态，恢复本身可再恢复）。
 *
 * 边界：
 * - 视图是「**文件层解析值**」，不读 DSH 进程 env（另一个进程的环境观测不到）、不读 `ov.conf`
 *   的 legacy `dsh` 段、不读工作区 `.openviking/config.json`；`warnings` 里固定说明。
 * - 文件不存在**不创建**（插件看不到连接信息时写进去只会更糟）；坏 JSON / 形状非法一律拒写。
 * - 本模块不 spawn、不重启 DSH（重启是硬要求，但只由用户手工做）；静态约束见测试 A 组。
 * - 错误文案与日志**不回显**文件内容、`account`/`user`/`api_key`/`url` 等字段；只给展示路径、
 *   键名、errno、备份文件名。
 *
 * 依赖全部可注入（`fs`/`timers`/`now`/`env`/`confPath`/`dshHome`），**构造期零 IO**（懒解析），
 * 这样既有的 `startService` 测试不会被本模块带到真实 home 去读文件。
 */
import { homedir } from 'node:os';
import path from 'node:path';
import {
  backupConfigFile,
  digestOf,
  isStrictlyInside,
  listConfigBackups,
  nodeFileOps,
  readConfigDocument,
  serializeConfig,
  systemTimers,
  writeConfigAtomic,
} from './config-store.js';
import { SettingsError } from './errors.js';
import type { SettingsErrorCode } from './errors.js';
import type { FieldError, FileOps, TimerApi } from './types.js';

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

export type QueryAccess = 'on' | 'off';
export type QueryAccessState = QueryAccess | 'mixed';

/** 写入白名单：四个查询键（顺序即写入/断言/页面顺序）。 */
export const QUERY_KNOBS = [
  'mcpEnabled',
  'autoRecall',
  'noAutoInject',
  'sessionHistoryPointer',
] as const;
export type QueryKnobName = (typeof QUERY_KNOBS)[number];

/** 只展示、永不写的采集键（Phase 1 裁决：采集恒定）。 */
export const READONLY_KNOBS = ['enabled', 'autoCapture'] as const;
export type ReadonlyKnobName = (typeof READONLY_KNOBS)[number];

/** 允许的开关取值（API 层与门面共用的白名单）。 */
export const QUERY_ACCESS_VALUES = ['on', 'off'] as const;

/** 真值表（D1 已裁决）：on = 插件四键默认值；off = 四键取反。 */
const QUERY_ON_VALUES: Readonly<Record<QueryKnobName, boolean>> = {
  mcpEnabled: true,
  autoRecall: true,
  noAutoInject: false,
  sessionHistoryPointer: true,
};
const QUERY_OFF_VALUES: Readonly<Record<QueryKnobName, boolean>> = {
  mcpEnabled: false,
  autoRecall: false,
  noAutoInject: true,
  sessionHistoryPointer: false,
};

/** 插件默认值（`shared/config-schema.mjs`；用于 `source:'default'` 与 `mixed` 判定）。 */
const KNOB_DEFAULTS: Readonly<Record<QueryKnobName | ReadonlyKnobName, boolean>> = {
  mcpEnabled: true,
  autoRecall: true,
  noAutoInject: false,
  sessionHistoryPointer: true,
  enabled: true,
  autoCapture: true,
};

/** 备份文件名候选（按当前配置文件 basename 生成，正常即 `ovcli.conf.bak-<14>`）。 */
const BACKUP_STAMP = /^\d{14}(?:-\d+)?$/;

export type MemoryKnobSource = 'plugin.dsh' | 'plugin' | 'default';

export interface MemoryKnobValue {
  value: boolean;
  source: MemoryKnobSource;
}

export type OpenVikingMemoryReason = 'missing' | 'unreadable' | 'invalid-json' | 'invalid-shape';

export interface OpenVikingMemoryBackup {
  /** `ovcli.conf.bak-20261209104500`（不含目录）。 */
  name: string;
  /** 展示用：`~/.openviking/<name>`。 */
  displayPath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface OpenVikingMemoryPluginInfo {
  installed: boolean;
  /** 声明了该 bundle 的 profile 名（如 `['desktop']`）。 */
  profiles: string[];
  /** 实测版本（读 `@openviking/dsh-memory-plugin/package.json`），失败省略。 */
  version?: string;
  /** 探测失败/部分失败的人类可读说明（不含敏感值）。 */
  note?: string;
}

export interface OpenVikingMemoryView {
  /** 绝对路径（与 overview 的绝对路径口径一致，方便用户去找文件）。 */
  path: string;
  /** 展示用：home 前缀折叠为 `~`；`path` 来自 env 且不在 home 下时 == path。 */
  displayPath: string;
  /** `'env'` = `OPENVIKING_CLI_CONFIG_FILE`；`'default'` = `~/.openviking`；`'injected'` = 测试/宿主注入。 */
  pathSource: 'env' | 'default' | 'injected';
  available: boolean;
  /** `available:false` 时非 null。 */
  reason: OpenVikingMemoryReason | null;
  exists: boolean;
  /** 当前文件文本 sha256 前 16（不存在的文件也给空文本摘要，便于乐观锁）。 */
  digest: string;
  sizeBytes: number;
  mtimeMs: number | null;
  plugin: OpenVikingMemoryPluginInfo;
  /** 解析出的四键；`available:false` 时为 null（不假装有解析结果）。 */
  knobs: Record<QueryKnobName, MemoryKnobValue> | null;
  readOnly: Record<ReadonlyKnobName, MemoryKnobValue> | null;
  queryAccess: QueryAccessState | null;
  backups: OpenVikingMemoryBackup[];
  warnings: string[];
}

export interface OpenVikingMemoryApplyInput {
  queryAccess: unknown;
  expectedDigest?: unknown;
}

export interface OpenVikingMemoryRestoreInput {
  name: unknown;
  expectedDigest?: unknown;
}

export interface OpenVikingMemoryApplyResult {
  applied: true;
  noop: boolean;
  queryAccess: QueryAccess;
  /** 实际变化的路径，如 `plugin.dsh.mcpEnabled`（白名单顺序）。 */
  changed: string[];
  backupPath?: string;
  digest: string;
  /** 恒 true：写后必须重启 DSH（文案在页面）。 */
  restartRequired: true;
  /** 落盘后的最新视图（省一次 GET；不额外读盘）。 */
  view: OpenVikingMemoryView;
}

export interface OpenVikingMemoryRestoreResult extends Omit<OpenVikingMemoryApplyResult, 'queryAccess' | 'changed'> {
  restoredFrom: string;
}

export interface OpenVikingMemoryDeps {
  /** 显式路径（测试/宿主注入）；缺省按 env + home 解析。 */
  confPath?: string;
  /** DSH 根（插件探测）；缺省 `os.homedir()/.dsh`。 */
  dshHome?: string;
  /** home 覆盖（`displayPath` 与默认路径共用）；缺省 `os.homedir()`。 */
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  fs?: FileOps;
  timers?: TimerApi;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface OpenVikingMemory {
  /** 只读：不建目录、不写、不删（含不 sweep 临时文件）。 */
  view(): OpenVikingMemoryView;
  apply(input: OpenVikingMemoryApplyInput): Promise<OpenVikingMemoryApplyResult>;
  restore(input: OpenVikingMemoryRestoreInput): Promise<OpenVikingMemoryRestoreResult>;
}

// ---------------------------------------------------------------------------
// 纯函数：路径 / 显示 / diff
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errnoOf(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** settings 层的错误码集合（这些 `code` 不是 errno，不能当原因展示）。 */
const SETTINGS_CODES: ReadonlySet<string> = new Set([
  'EINVALID',
  'ECONFLICT',
  'EBACKUP',
  'EWRITE',
  'EBUILD',
  'EAPPLY',
  'ERESTORE',
  'EUNAVAILABLE',
]);

/** 沿 cause 链取 errno（`writeConfigAtomic`/`readConfigDocument` 会把原始 errno 包进 SettingsError）。 */
function errnoDeep(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || typeof current !== 'object') return undefined;
    const code = errnoOf(current);
    if (code !== undefined && !SETTINGS_CODES.has(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `~` / `~/x` 展开为 home；其余按当前工作目录解析（与插件 `normalizePath` 同口径）。 */
function normalizePath(value: string, home: string): string {
  const trimmed = value.trim();
  if (trimmed === '~' || trimmed === '~/') return path.resolve(home);
  if (/^~[\\/]/.test(trimmed)) return path.resolve(path.join(home, trimmed.slice(2)));
  return path.resolve(trimmed);
}

/** 展示路径：位于 home 下折叠成 `~`（统一正斜杠）；否则原样。 */
export function formatDisplayPath(target: string, home: string): string {
  const resolved = path.resolve(target);
  const base = path.resolve(home);
  if (!isStrictlyInside(base, resolved)) return resolved;
  const rel = path.relative(base, resolved).split(path.sep).join('/');
  return `~/${rel}`;
}

/** 配置文件路径解析：注入 > `OPENVIKING_CLI_CONFIG_FILE` > `~/.openviking/ovcli.conf`。 */
export function resolveOvcliConfPath(options: {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
} = {}): { path: string; displayPath: string; source: 'env' | 'default' } {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const fromEnv = (env.OPENVIKING_CLI_CONFIG_FILE ?? '').trim();
  if (fromEnv !== '') {
    const resolved = normalizePath(fromEnv, home);
    return { path: resolved, displayPath: formatDisplayPath(resolved, home), source: 'env' };
  }
  const fallback = path.join(path.resolve(home), '.openviking', 'ovcli.conf');
  return { path: fallback, displayPath: formatDisplayPath(fallback, home), source: 'default' };
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
  }
  return false;
}

/**
 * 两棵 JSON 树之间变化的叶子路径（升序、去重）：
 * - 对象逐键递归（并集）；**新增/删除的对象子树也逐个叶子展开**（否则 `plugin.dsh` 从无到有
 *   只会得到 `plugin.dsh` 一条，白名单断言就没法逐键核对）；
 * - 数组与标量视为叶子（重排/长度变化记该路径本身）；
 * - 深度相等 → `[]`；根不是对象 → `['<root>']`。
 */
export function changedLeafPaths(before: unknown, after: unknown): string[] {
  const out: string[] = [];
  const walk = (left: unknown, right: unknown, prefix: string): void => {
    const leftBag = isPlainObject(left) ? left : undefined;
    const rightBag = isPlainObject(right) ? right : undefined;
    if (leftBag !== undefined && rightBag !== undefined) {
      const keys = new Set([...Object.keys(leftBag), ...Object.keys(rightBag)]);
      for (const key of [...keys].sort()) {
        const next = prefix === '' ? key : `${prefix}.${key}`;
        walk(leftBag[key], rightBag[key], next);
      }
      return;
    }
    if (leftBag !== undefined && right === undefined) {
      walk(leftBag, {}, prefix);
      return;
    }
    if (rightBag !== undefined && left === undefined) {
      walk({}, rightBag, prefix);
      return;
    }
    if (deepEqual(left, right)) return;
    out.push(prefix === '' ? '<root>' : prefix);
  };
  walk(before, after, '');
  return [...new Set(out)].sort();
}

/** 按插件口径归一布尔（`"1"/"true"/"yes"/"on"` 等）；无法解析 → undefined（回落默认）。 */
function coerceKnob(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return undefined;
}

function fail(
  code: SettingsErrorCode,
  message: string,
  extra: {
    cause?: unknown;
    fields?: readonly FieldError[];
    backupPath?: string;
    rolledBack?: boolean;
    details?: Record<string, unknown>;
  } = {},
): SettingsError {
  return new SettingsError(message, {
    code,
    ...(extra.fields === undefined ? {} : { fields: extra.fields }),
    ...(extra.backupPath === undefined ? {} : { backupPath: extra.backupPath }),
    ...(extra.rolledBack === undefined ? {} : { rolledBack: extra.rolledBack }),
    ...(extra.details === undefined ? {} : { details: extra.details }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });
}

function fieldError(pathname: string, message: string): FieldError {
  return { path: pathname, message };
}

// ---------------------------------------------------------------------------
// 插件安装探测（只读；失败降级为 note）
// ---------------------------------------------------------------------------

const OPENVIKING_PLUGIN = '@openviking/dsh-memory-plugin';

function readVersion(ops: FileOps, file: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(ops.readText(file));
    if (isPlainObject(parsed) && typeof parsed.version === 'string' && parsed.version !== '') {
      return parsed.version;
    }
  } catch {
    // 探测是 best-effort：读不到就不显示版本。
  }
  return undefined;
}

function hasPluginBundle(file: string, ops: FileOps): boolean {
  try {
    const parsed: unknown = JSON.parse(ops.readText(file));
    if (!isPlainObject(parsed)) return false;
    const dsh = parsed.dsh;
    if (!isPlainObject(dsh)) return false;
    const profile = dsh.profile;
    if (!isPlainObject(profile)) return false;
    const bundles = profile.bundles;
    return Array.isArray(bundles) && bundles.includes(OPENVIKING_PLUGIN);
  } catch {
    return false;
  }
}

function probePlugin(options: {
  ops: FileOps;
  dshHome: string;
  home: string;
}): OpenVikingMemoryPluginInfo {
  const { ops, dshHome, home } = options;
  const root = path.resolve(dshHome);
  const display = formatDisplayPath(root, home);
  let names: string[];
  try {
    names = ops.readdir(path.join(root, 'profiles'));
  } catch (err) {
    return {
      installed: false,
      profiles: [],
      note: `无法读取 DSH profile 目录（${display}/profiles）：${errnoOf(err) ?? messageOf(err)}`,
    };
  }
  const profiles: string[] = [];
  for (const name of [...names].sort()) {
    if (hasPluginBundle(path.join(root, 'profiles', name, 'package.json'), ops)) profiles.push(name);
  }
  const version = readVersion(ops, path.join(root, 'node_modules', OPENVIKING_PLUGIN, 'package.json'))
    ?? profiles
      .map((name) => readVersion(ops, path.join(root, 'profiles', name, 'node_modules', OPENVIKING_PLUGIN, 'package.json')))
      .find((value) => value !== undefined);
  const info: OpenVikingMemoryPluginInfo = { installed: profiles.length > 0, profiles };
  if (version !== undefined) info.version = version;
  if (!info.installed) {
    info.note = `未在 ${display}/profiles 下的 profile 中发现 ${OPENVIKING_PLUGIN}；`
      + '未安装时本开关不会生效（采集与连接配置不受影响）。';
  }
  return info;
}

// ---------------------------------------------------------------------------
// 门面实现
// ---------------------------------------------------------------------------

interface ResolvedPath {
  path: string;
  displayPath: string;
  source: 'env' | 'default' | 'injected';
}

interface ParsedKnobs {
  knobs: Record<QueryKnobName, MemoryKnobValue>;
  readOnly: Record<ReadonlyKnobName, MemoryKnobValue>;
  queryAccess: QueryAccessState;
  warnings: string[];
}

const VIEW_NOTE = '状态为 ovcli.conf 的**文件层解析值**（plugin.dsh > plugin > 插件默认），'
  + '不含 DSH 进程环境变量与 ov.conf 的 legacy 段。';

/** 从「两层对象」解析四键与两个只读键（纯函数：便于单测与写后校验复用）。 */
function parseKnobs(
  sharedPlugin: Record<string, unknown> | undefined,
  dshPlugin: Record<string, unknown> | undefined,
): ParsedKnobs {
  const warnings: string[] = [];
  const resolve = (key: QueryKnobName | ReadonlyKnobName): MemoryKnobValue => {
    for (const [layer, bag] of [
      ['plugin.dsh', dshPlugin],
      ['plugin', sharedPlugin],
    ] as const) {
      if (bag === undefined) continue;
      if (!Object.hasOwn(bag, key)) continue;
      const raw = bag[key];
      const parsed = coerceKnob(raw);
      if (parsed === undefined) {
        warnings.push(`${layer}.${key} 的值无法解析，按默认值展示。`);
        return { value: KNOB_DEFAULTS[key], source: 'default' };
      }
      return { value: parsed, source: layer };
    }
    return { value: KNOB_DEFAULTS[key], source: 'default' };
  };

  const knobs = {} as Record<QueryKnobName, MemoryKnobValue>;
  for (const key of QUERY_KNOBS) knobs[key] = resolve(key);
  const readOnly = {} as Record<ReadonlyKnobName, MemoryKnobValue>;
  for (const key of READONLY_KNOBS) readOnly[key] = resolve(key);

  const allOn = QUERY_KNOBS.every((key) => knobs[key].value === QUERY_ON_VALUES[key]);
  const allOff = QUERY_KNOBS.every((key) => knobs[key].value === QUERY_OFF_VALUES[key]);
  const queryAccess: QueryAccessState = allOn ? 'on' : allOff ? 'off' : 'mixed';
  return { knobs, readOnly, queryAccess, warnings };
}

/** 备份过滤：只认 `<basename>.bak-<14 位时间戳>[-n]`，其它同前缀文件忽略。 */
function isBackupName(name: string, base: string): boolean {
  const prefix = `${base}.bak-`;
  if (!name.startsWith(prefix)) return false;
  return BACKUP_STAMP.test(name.slice(prefix.length));
}

/** 白名单违例：除 `plugin.dsh` 的四键外，任何路径变化都算越界（内部不变量断言用）。 */
export function whitelistViolations(beforeRaw: unknown, nextRaw: unknown): string[] {
  return changedLeafPaths(beforeRaw, nextRaw).filter((item) => {
    if (!item.startsWith('plugin.dsh.')) return true;
    const key = item.slice('plugin.dsh.'.length);
    return !(QUERY_KNOBS as readonly string[]).includes(key);
  });
}

/**
 * 采集键的**有效值**（`plugin.dsh` > `plugin` > 默认 true）。
 * 用于两个不变量：① 写前基线（写后读回比对）；② restore 拒绝「会改变采集开关」的备份。
 */
function resolveCollectionValues(
  raw: Readonly<Record<string, unknown>>,
): Record<ReadonlyKnobName, boolean> {
  const shared = isPlainObject(raw.plugin) ? raw.plugin : undefined;
  const dsh = shared !== undefined && isPlainObject(shared.dsh) ? shared.dsh : undefined;
  const out = {} as Record<ReadonlyKnobName, boolean>;
  for (const key of READONLY_KNOBS) {
    let value = KNOB_DEFAULTS[key];
    for (const bag of [dsh, shared]) {
      if (bag === undefined || !Object.hasOwn(bag, key)) continue;
      value = coerceKnob(bag[key]) ?? KNOB_DEFAULTS[key];
      break;
    }
    out[key] = value;
  }
  return out;
}

/**
 * 形状归一（**只用于 diff/白名单**，不改写磁盘）：`plugin` / `plugin.dsh` 为 `null` 时按空对象参与
 * 比较——否则「null → 对象」会被当成白名单外变化而误拒（p2-plan §4.3：null 当缺省、可写）。
 */
function normalizeShapeForDiff(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
  if (copy.plugin === null) copy.plugin = {};
  const shared = copy.plugin;
  if (isPlainObject(shared) && shared.dsh === null) shared.dsh = {};
  return copy;
}

/** 只取 mtime（写后给 view 用；失败 → null，不抛）。 */
function readMtime(ops: FileOps, file: string): number | null {
  try {
    return ops.stat(file).mtimeMs;
  } catch {
    return null;
  }
}

function listBackups(ops: FileOps, file: string, home: string): OpenVikingMemoryBackup[] {  const base = path.basename(file);
  return listConfigBackups(file, { fs: ops })
    .filter((entry) => isBackupName(entry.name, base))
    .map((entry) => ({
      name: entry.name,
      displayPath: formatDisplayPath(entry.path, home),
      sizeBytes: entry.size,
      mtimeMs: entry.mtimeMs,
    }));
}

export function createOpenVikingMemory(deps: OpenVikingMemoryDeps = {}): OpenVikingMemory {
  const ops = deps.fs ?? nodeFileOps;
  const timers = deps.timers ?? systemTimers;
  const now = deps.now ?? (() => new Date());
  const env = deps.env ?? process.env;
  const home = path.resolve(deps.home ?? homedir());
  const log = deps.log ?? (() => undefined);

  // 构造期零 IO：路径、DSH 根、插件探测都在调用时才算。
  const resolvePath = (): ResolvedPath => {
    if (deps.confPath !== undefined && deps.confPath.trim() !== '') {
      const resolved = path.resolve(deps.confPath);
      return { path: resolved, displayPath: formatDisplayPath(resolved, home), source: 'injected' };
    }
    const base = resolveOvcliConfPath({ home, env });
    return { path: base.path, displayPath: base.displayPath, source: base.source };
  };
  const dshHome = path.resolve(deps.dshHome ?? path.join(home, '.dsh'));

  const envWarnings = (): string[] => {
    const warnings: string[] = [];
    if ((env.OPENVIKING_CONFIG_FILE ?? '').trim() !== ''
      && (env.OPENVIKING_CLI_CONFIG_FILE ?? '').trim() === '') {
      warnings.push('检测到 OPENVIKING_CONFIG_FILE：本页只跟随 OPENVIKING_CLI_CONFIG_FILE，'
        + '不会写入该兼容文件（避免把 plugin 段写进 ov.conf）。');
    }
    return warnings;
  };

  const assembleView = (
    pathInfo: ResolvedPath,
    doc: {
      exists: boolean;
      text: string;
      raw: Readonly<Record<string, unknown>>;
      digest: string;
      mtimeMs: number | null;
      sizeBytes: number;
    },
    unavailable: { reason: OpenVikingMemoryReason; warnings: string[] } | undefined,
    warnings: string[],
  ): OpenVikingMemoryView => {
    const pluginInfo = probePlugin({ ops, dshHome, home });
    const backups = listBackups(ops, pathInfo.path, home);
    const base: OpenVikingMemoryView = {
      path: pathInfo.path,
      displayPath: pathInfo.displayPath,
      pathSource: pathInfo.source,
      available: false,
      reason: null,
      exists: doc.exists,
      digest: doc.digest,
      sizeBytes: doc.sizeBytes,
      mtimeMs: doc.mtimeMs,
      plugin: pluginInfo,
      knobs: null,
      readOnly: null,
      queryAccess: null,
      backups,
      warnings: [],
    };
    const merged = [...warnings];
    if (pluginInfo.note !== undefined && !pluginInfo.installed) merged.push(pluginInfo.note);
    if (backups.length > 20) merged.push(`备份文件较多（${backups.length} 个），建议定期清理。`);
    if (unavailable !== undefined) {
      return {
        ...base,
        reason: unavailable.reason,
        warnings: [...merged, ...unavailable.warnings],
      };
    }
    const shared = isPlainObject(doc.raw.plugin) ? doc.raw.plugin : undefined;
    const dshBag = shared !== undefined && isPlainObject(shared.dsh) ? shared.dsh : undefined;
    const parsed = parseKnobs(shared, dshBag);
    if (shared !== undefined && Object.hasOwn(shared, 'dsh') && shared.dsh === null) {
      merged.push('plugin.dsh 为 null，按缺省处理（保存时会写成对象）。');
    }
    return {
      ...base,
      available: true,
      knobs: parsed.knobs,
      readOnly: parsed.readOnly,
      queryAccess: parsed.queryAccess,
      warnings: [...merged, ...parsed.warnings, VIEW_NOTE],
    };
  };

  /** 读磁盘并分类（不抛：状态机把每种失败映射成 `reason`）。 */
  const readState = (
    pathInfo: ResolvedPath,
  ): { doc: ReturnType<typeof readConfigDocument>; unavailable?: { reason: OpenVikingMemoryReason; warnings: string[] } } => {
    let doc: ReturnType<typeof readConfigDocument>;
    try {
      doc = readConfigDocument(pathInfo.path, { fs: ops });
    } catch (err) {
      // 读失败时尽量如实报「文件是否存在」；exists 本身也可能失败，那就按不存在处理。
      let exists = false;
      try {
        exists = ops.exists(pathInfo.path);
      } catch {
        exists = false;
      }
      const empty: ReturnType<typeof readConfigDocument> = {
        file: pathInfo.path,
        exists,
        text: '',
        raw: {},
        digest: digestOf(''),
        mtimeMs: null,
        sizeBytes: 0,
      };
      return {
        doc: empty,
        unavailable: {
          reason: 'unreadable',
          warnings: [`无法读取 ${pathInfo.displayPath}：${errnoDeep(err) ?? 'EUNKNOWN'}（未做任何修改）`],
        },
      };
    }
    if (!doc.exists) {
      return {
        doc,
        unavailable: {
          reason: 'missing',
          warnings: [`未找到 ${pathInfo.displayPath}：请先完成 OpenViking 连接配置；本页不会创建该文件。`],
        },
      };
    }
    if (doc.parseError !== undefined) {
      return {
        doc,
        unavailable: {
          reason: 'invalid-json',
          warnings: [`${pathInfo.displayPath} 不是合法的 JSON 对象；为避免覆盖用户数据，未做任何修改。`],
        },
      };
    }
    const shared = doc.raw.plugin;
    if (shared !== undefined && shared !== null && !isPlainObject(shared)) {
      return {
        doc,
        unavailable: {
          reason: 'invalid-shape',
          warnings: [`${pathInfo.displayPath} 的 plugin 不是对象；为避免覆盖用户数据，未做任何修改。`],
        },
      };
    }
    if (isPlainObject(shared) && Object.hasOwn(shared, 'dsh')) {
      const dshBag = shared.dsh;
      if (dshBag !== null && dshBag !== undefined && !isPlainObject(dshBag)) {
        return {
          doc,
          unavailable: {
            reason: 'invalid-shape',
            warnings: [`${pathInfo.displayPath} 的 plugin.dsh 不是对象；为避免覆盖用户数据，未做任何修改。`],
          },
        };
      }
    }
    return { doc };
  };

  const view = (): OpenVikingMemoryView => {
    const pathInfo = resolvePath();
    const state = readState(pathInfo);
    return assembleView(pathInfo, state.doc, state.unavailable, envWarnings());
  };

  /** 进程内 FIFO：写事务串行（同 `settings/service.ts` 的 8 行模式，不引新锁）。 */
  let chain: Promise<unknown> = Promise.resolve();
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const task = chain.then(() => work());
    chain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  const validateApplyInput = (input: OpenVikingMemoryApplyInput): { queryAccess: QueryAccess; expectedDigest?: string } => {
    if (!isPlainObject(input)) {
      throw fail('EINVALID', '记忆查询设置保存失败：请求体需为对象。', {
        fields: [fieldError('', '请求体需为对象')],
      });
    }
    const raw = input as unknown as Record<string, unknown>;
    const unknownKey = Object.keys(raw).find((key) => key !== 'queryAccess' && key !== 'expectedDigest');
    if (unknownKey !== undefined) {
      throw fail('EINVALID', `记忆查询设置保存失败：未知字段 ${unknownKey}。`, {
        fields: [fieldError(unknownKey, `未知字段：${unknownKey}`)],
      });
    }
    const queryAccess = raw.queryAccess;
    if (typeof queryAccess !== 'string' || !(QUERY_ACCESS_VALUES as readonly string[]).includes(queryAccess)) {
      throw fail('EINVALID', '记忆查询设置保存失败：queryAccess 需为 on/off。', {
        fields: [fieldError('queryAccess', `queryAccess 需为 on/off，实际：${String(queryAccess)}`)],
      });
    }
    let expectedDigest: string | undefined;
    if (raw.expectedDigest !== undefined && raw.expectedDigest !== null) {
      if (typeof raw.expectedDigest !== 'string' || !/^[0-9a-f]{16}$/.test(raw.expectedDigest)) {
        throw fail('EINVALID', '记忆查询设置保存失败：expectedDigest 需为 16 位小写十六进制。', {
          fields: [fieldError('expectedDigest', 'expectedDigest 需为 16 位小写十六进制')],
        });
      }
      expectedDigest = raw.expectedDigest;
    }
    return { queryAccess: queryAccess as QueryAccess, ...(expectedDigest === undefined ? {} : { expectedDigest }) };
  };

  const conflict = (message: string): SettingsError => fail('ECONFLICT', message);

  /**
   * 事务尾段：备份 → 原子写 → **真实读回校验** → 失败回滚。返回写后备份路径。
   *
   * 读回校验不是「把同一份 nextText 再 diff 一次」（那与写前断言同输入、恒真），而是：读回文本必须逐字等于
   * `nextText` → **重新 `JSON.parse`** → ① `expect.query` 给定时四键必须等于目标值；② `expect.collection`
   * 给定时采集两键（`plugin.dsh` > `plugin` > 默认）必须与写前基线一致。任一不满足 → 回滚 + `EWRITE`。
   *
   * `expect.collection` 也用于 restore（等价于「整文件恢复不得改变采集开关」的写后复核）。
   */
  const commit = (options: {
    pathInfo: ResolvedPath;
    beforeText: string;
    nextText: string;
    expect: {
      query?: Readonly<Record<QueryKnobName, boolean>>;
      collection?: Readonly<Record<ReadonlyKnobName, boolean>>;
    };
  }): { backupPath: string } => {
    const { pathInfo, beforeText, nextText, expect } = options;
    let backupPath: string;
    try {
      backupPath = backupConfigFile(pathInfo.path, beforeText, { fs: ops, now });
    } catch (err) {
      const detail = errnoDeep(err) ?? messageOf(err);
      throw fail('EBACKUP', `记忆查询设置保存失败：无法创建备份（${pathInfo.displayPath}.bak-…）。`
        + `原因：${detail}。配置未改动。`, { cause: err, details: { path: pathInfo.path } });
    }
    try {
      writeConfigAtomic(pathInfo.path, nextText, { fs: ops, timers });
    } catch (err) {
      const detail = errnoDeep(err) ?? messageOf(err);
      throw fail('EWRITE', `记忆查询设置保存失败：无法原子写入 ${pathInfo.displayPath}。`
        + `原因：${detail}。配置未改动（备份：${path.basename(backupPath)}）。`,
      { cause: err, backupPath, details: { path: pathInfo.path } });
    }
    const reason = verifyReadBack(pathInfo.path, nextText, expect);
    if (reason !== undefined) {
      try {
        writeConfigAtomic(pathInfo.path, beforeText, { fs: ops, timers });
      } catch (rollbackErr) {
        throw fail('EWRITE', `记忆查询设置保存失败：写入后校验失败（${reason}），且回滚失败`
          + `（${errnoDeep(rollbackErr) ?? messageOf(rollbackErr)}）。请用备份手工恢复：${path.basename(backupPath)}。`,
        { backupPath, rolledBack: false, details: { path: pathInfo.path } });
      }
      throw fail('EWRITE', `记忆查询设置保存失败：写入后校验失败（${reason}），已回滚到原内容。`,
        { backupPath, rolledBack: true, details: { path: pathInfo.path } });
    }
    return { backupPath };
  };

  /** 读回校验：返 undefined = 通过；否则返回失败原因（供回滚 + 错误文案）。 */
  const verifyReadBack = (
    file: string,
    expectedText: string,
    expect: {
      query?: Readonly<Record<QueryKnobName, boolean>>;
      collection?: Readonly<Record<ReadonlyKnobName, boolean>>;
    },
  ): string | undefined => {
    let text: string;
    try {
      text = ops.readText(file);
    } catch (err) {
      return `读回失败：${errnoDeep(err) ?? messageOf(err)}`;
    }
    if (text !== expectedText) return '读回内容与写入不一致';
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return '读回内容不是合法 JSON';
    }
    if (!isPlainObject(parsed)) return '读回内容不是 JSON 对象';
    if (expect.query !== undefined) {
      const shared = isPlainObject(parsed.plugin) ? parsed.plugin : undefined;
      const dsh = shared !== undefined && isPlainObject(shared.dsh) ? shared.dsh : undefined;
      const parsedKnobs = parseKnobs(shared, dsh).knobs;
      const bad = QUERY_KNOBS.find((key) => parsedKnobs[key].value !== expect.query?.[key]);
      if (bad !== undefined) return `读回后 ${bad} 与目标值不一致`;
    }
    if (expect.collection !== undefined) {
      const actual = resolveCollectionValues(parsed);
      const bad = READONLY_KNOBS.find((key) => actual[key] !== expect.collection?.[key]);
      if (bad !== undefined) return `读回后采集键 ${bad} 发生变化`;
    }
    return undefined;
  };

  const apply = (input: OpenVikingMemoryApplyInput): Promise<OpenVikingMemoryApplyResult> =>
    enqueue(async () => {
      const { queryAccess, expectedDigest } = validateApplyInput(input);
      const pathInfo = resolvePath();
      const state = readState(pathInfo);
      if (state.unavailable !== undefined) {
        const { reason, warnings } = state.unavailable;
        const detail = warnings[0] ?? '配置文件不可用';
        if (reason === 'invalid-json' || reason === 'invalid-shape') {
          // D4：状态冲突（不覆盖用户数据）→ 409，而不是 503「不可用」。
          throw conflict(`记忆查询设置保存失败：${detail}`);
        }
        throw fail('EUNAVAILABLE', `记忆查询设置保存失败：${detail}`, {
          details: { path: pathInfo.path, reason },
        });
      }
      const doc = state.doc;
      if (expectedDigest !== undefined && expectedDigest !== doc.digest) {
        throw conflict('记忆查询设置保存失败：配置文件已被其它程序修改（digest 不一致）。请刷新后重试。');
      }
      const target = queryAccess === 'on' ? QUERY_ON_VALUES : QUERY_OFF_VALUES;
      const beforeRaw = normalizeShapeForDiff(doc.raw);
      /** 采集两键的写前基线：写后读回必须与之一致（`enabled`/`autoCapture` 不可变）。 */
      const beforeCollection = resolveCollectionValues(doc.raw);
      const sharedBefore = isPlainObject(beforeRaw.plugin) ? beforeRaw.plugin : undefined;
      const dshBefore = sharedBefore !== undefined && isPlainObject(sharedBefore.dsh)
        ? sharedBefore.dsh
        : undefined;
      const alreadyPinned = QUERY_KNOBS.every((key) => {
        if (dshBefore === undefined) return false;
        const current = dshBefore[key];
        return typeof current === 'boolean' && current === target[key];
      });
      if (alreadyPinned) {
        return {
          applied: true,
          noop: true,
          queryAccess,
          changed: [],
          digest: doc.digest,
          restartRequired: true,
          view: assembleView(pathInfo, doc, undefined, envWarnings()),
        };
      }

      const next = JSON.parse(doc.text) as Record<string, unknown>;
      if (!isPlainObject(next.plugin)) next.plugin = {};
      const sharedNext = next.plugin as Record<string, unknown>;
      if (!isPlainObject(sharedNext.dsh)) sharedNext.dsh = {};
      const dshNext = sharedNext.dsh as Record<string, unknown>;
      for (const key of QUERY_KNOBS) dshNext[key] = target[key];

      const changedAll = changedLeafPaths(beforeRaw, next);
      const outside = whitelistViolations(beforeRaw, next);
      if (outside.length > 0) {
        throw fail('EWRITE', `记忆查询设置保存失败：写入内容越过白名单（${outside.join(', ')}），已中止且未写盘。`, {
          details: { path: pathInfo.path, outside },
        });
      }

      const nextText = serializeConfig(next);
      const dir = path.dirname(pathInfo.path);
      if (!ops.exists(dir)) {
        throw fail('EUNAVAILABLE', `记忆查询设置保存失败：目录不存在（${formatDisplayPath(dir, home)}），`
          + '本页不会创建目录；请先完成 OpenViking 连接配置。', {
          details: { path: pathInfo.path, reason: 'missing' },
        });
      }
      const { backupPath } = commit({
        pathInfo,
        beforeText: doc.text,
        nextText,
        // 写后真实读回：四键必须等于目标；采集两键必须与写前基线一致。
        expect: { query: target, collection: beforeCollection },
      });
      log(`[openviking-memory] apply ok queryAccess=${queryAccess} changed=${changedAll.length} `
        + `backup=${path.basename(backupPath)}`);
      const afterDoc = {
        exists: true,
        text: nextText,
        raw: next,
        digest: digestOf(nextText),
        // 只 stat 一次（不重读文件）：让返回的 view 与随后的 GET 一致（mtime/size）。
        mtimeMs: readMtime(ops, pathInfo.path),
        sizeBytes: Buffer.byteLength(nextText, 'utf8'),
      };
      return {
        applied: true,
        noop: false,
        queryAccess,
        changed: QUERY_KNOBS.map((key) => `plugin.dsh.${key}`).filter((item) => changedAll.includes(item)),
        backupPath,
        digest: afterDoc.digest,
        restartRequired: true,
        view: assembleView(pathInfo, afterDoc, undefined, envWarnings()),
      };
    });

  const restore = (input: OpenVikingMemoryRestoreInput): Promise<OpenVikingMemoryRestoreResult> =>
    enqueue(async () => {
      if (!isPlainObject(input)) {
        throw fail('EINVALID', '记忆查询设置恢复失败：请求体需为对象。', {
          fields: [fieldError('', '请求体需为对象')],
        });
      }
      const raw = input as unknown as Record<string, unknown>;
      const unknownKey = Object.keys(raw).find((key) => key !== 'name' && key !== 'expectedDigest');
      if (unknownKey !== undefined) {
        throw fail('EINVALID', `记忆查询设置恢复失败：未知字段 ${unknownKey}。`, {
          fields: [fieldError(unknownKey, `未知字段：${unknownKey}`)],
        });
      }
      const name = raw.name;
      if (typeof name !== 'string' || name.trim() === '') {
        throw fail('ERESTORE', '记忆查询设置恢复失败：name 需为非空字符串。', {
          fields: [fieldError('name', 'name 需为非空字符串')],
        });
      }
      const pathInfo = resolvePath();
      const dir = path.dirname(pathInfo.path);
      const base = path.basename(pathInfo.path);
      const trimmed = name.trim();
      if (/[\\/]/.test(trimmed) || !isBackupName(trimmed, base)) {
        throw fail('ERESTORE', `记忆查询设置恢复失败：${trimmed} 不是本配置文件的备份文件名。`,
          { fields: [fieldError('name', `不是 ${base} 的备份文件名`)] });
      }
      const target = path.resolve(dir, trimmed);
      if (!isStrictlyInside(dir, target)) {
        throw fail('ERESTORE', '记忆查询设置恢复失败：备份路径越界。', {
          fields: [fieldError('name', '备份路径越界')],
        });
      }
      if (!ops.exists(target)) {
        throw fail('ERESTORE', `记忆查询设置恢复失败：未找到备份 ${trimmed}。`, {
          fields: [fieldError('name', `备份不存在：${trimmed}`)],
        });
      }
      let backupText: string;
      let backupRaw: unknown;
      try {
        backupText = ops.readText(target);
        backupRaw = JSON.parse(backupText);
      } catch (err) {
        throw fail('ERESTORE', `记忆查询设置恢复失败：备份 ${trimmed} 不可读或不是合法 JSON`
          + `（${errnoDeep(err) ?? messageOf(err)}），未做任何修改。`, { cause: err });
      }
      if (!isPlainObject(backupRaw)) {
        throw fail('ERESTORE', `记忆查询设置恢复失败：备份 ${trimmed} 的内容不是 JSON 对象，未做任何修改。`);
      }

      const state = readState(pathInfo);
      if (state.unavailable !== undefined) {
        const { reason, warnings } = state.unavailable;
        // 恢复正是「坏文件」的补救手段：只有缺失/不可读才拒绝；坏 JSON/形状允许被覆盖
        //（当前态仍会先备份，恢复本身可再回退）。
        if (reason === 'missing' || reason === 'unreadable') {
          throw fail('EUNAVAILABLE', `记忆查询设置恢复失败：${warnings[0] ?? '配置文件不可用'}`, {
            details: { path: pathInfo.path, reason },
          });
        }
      }
      const doc = state.doc;
      if (raw.expectedDigest !== undefined && raw.expectedDigest !== null) {
        if (typeof raw.expectedDigest !== 'string' || !/^[0-9a-f]{16}$/.test(raw.expectedDigest)) {
          throw fail('EINVALID', '记忆查询设置恢复失败：expectedDigest 需为 16 位小写十六进制。', {
            fields: [fieldError('expectedDigest', 'expectedDigest 需为 16 位小写十六进制')],
          });
        }
        if (raw.expectedDigest !== doc.digest) {
          throw conflict('记忆查询设置恢复失败：配置文件已被其它程序修改（digest 不一致）。请刷新后重试。');
        }
      }
      // 采集恒定（F2）：整文件恢复会连带还原连接字段，但**不得改变采集开关**。
      // 仅在当前文件可读且形状合法时比较（坏文件本身就是恢复对象，没有可信的"当前采集值"）。
      const currentValid = state.unavailable === undefined;
      const backupCollection = resolveCollectionValues(backupRaw as Record<string, unknown>);
      let currentCollection: Record<ReadonlyKnobName, boolean> | undefined;
      if (currentValid) {
        currentCollection = resolveCollectionValues(doc.raw);
        const drift = READONLY_KNOBS.filter((key) => currentCollection?.[key] !== backupCollection[key]);
        if (drift.length > 0) {
          throw fail('ERESTORE', `记忆查询设置恢复失败：备份 ${trimmed} 会改变采集开关`
            + `（${drift.join(' / ')}），出于「采集恒定」已拒绝，未做任何修改。`, {
            details: { path: pathInfo.path, drift },
          });
        }
      }
      // 恢复 = 逐字节写回备份原文（不重新序列化）；恢复前先备份当前态，恢复本身可再恢复。
      const { backupPath } = commit({
        pathInfo,
        beforeText: doc.text,
        nextText: backupText,
        // 写后复核：文本逐字 + 采集两键保持（坏当前文件无法比较，只校验文本/JSON 形状）。
        expect: currentCollection === undefined ? {} : { collection: currentCollection },
      });
      log(`[openviking-memory] restore ok from=${trimmed} backup=${path.basename(backupPath)}`);
      const afterDoc = {
        exists: true,
        text: backupText,
        raw: backupRaw as Record<string, unknown>,
        digest: digestOf(backupText),
        mtimeMs: readMtime(ops, pathInfo.path),
        sizeBytes: Buffer.byteLength(backupText, 'utf8'),
      };
      return {
        applied: true,
        noop: false,
        restoredFrom: trimmed,
        backupPath,
        digest: afterDoc.digest,
        restartRequired: true,
        view: assembleView(pathInfo, afterDoc, undefined, envWarnings()),
      };
    });

  return { view, apply, restore };
}
