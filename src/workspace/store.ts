/**
 * 工作区 → 知识库组映射存储：集中式装配使用 `workspace-config.json`，单独构造时保留 `<dataDir>/workspaces.json` 兼容格式。
 *
 * - 文件结构 `{version:1, workspaces:[{path, group}]}`；文件不存在视为空映射；
 * - 路径必须为绝对路径；规范化 = trim → 平台绝对校验 → path.resolve → 去尾部分隔符；
 * - Windows 比较不区分大小写、POSIX 区分大小写；按路径段最长前缀匹配（不做 symlink 解析）；
 * - 读取：非法 JSON / 非对象 / version≠1 / workspaces 非数组 → 空列表 + 警告（digest 仍对原文计算）；
 *   非法条目跳过 + 警告；重复路径后者跳过 + 警告；读失败（非 ENOENT）→ SettingsError{UNAVAILABLE}；
 * - 保存：字段校验 collect-all、路径规范化去重、组必须存在、expectedDigest 必填乐观锁、
 *   同目录临时文件 + rename 原子写（复用 writeConfigAtomic；不备份、不写 config.json）。
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  digestOf,
  nodeFileOps,
  serializeConfig,
  systemTimers,
  writeConfigAtomic,
} from '../settings/config-store.js';
import { SettingsError } from '../settings/errors.js';
import type { FieldError, FileOps, TimerApi } from '../settings/types.js';
import type { WorkspaceConfigStore } from './config-store.js';

export const WORKSPACES_FILE_NAME = 'workspaces.json';
export const WORKSPACES_VERSION = 1 as const;

export interface WorkspaceEntry {
  path: string;
  group: string;
}

/** 兼容旧命名（与 WorkspaceEntry 同构）。 */
export type WorkspaceMapping = WorkspaceEntry;

export interface WorkspacesDocument {
  version: 1;
  workspaces: WorkspaceEntry[];
}

export interface WorkspacesView {
  version: 1;
  workspaces: WorkspaceEntry[];
  digest: string;
}

export interface WorkspacesReadResult {
  document: WorkspacesDocument;
  digest: string;
  exists: boolean;
  warnings: string[];
  text: string;
}

export interface WorkspacesReadOptions {
  fs?: FileOps;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
}

export interface WorkspacesValidationOptions {
  platform?: NodeJS.Platform;
  knownGroups?: readonly string[] | ReadonlySet<string>;
}

export interface WorkspacesValidationResult {
  workspaces: WorkspaceEntry[];
  errors: FieldError[];
}

export interface WorkspacesStoreOptions {
  /** 绝对路径。未注入集中式配置时使用 `<dataDir>/workspaces.json`。 */
  file: string;
  fs?: FileOps;
  timers?: TimerApi;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
  /** 服务正式装配时使用的集中式工作区配置。 */
  config?: WorkspaceConfigStore;
}

export type WorkspacePathValidation =
  | { ok: true; path: string }
  | { ok: false; message: string };

/** workspace 输入校验错误（MCP/服务层捕获成 isError 或明确错误信号）。 */
export class WorkspaceInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceInputError';
  }
}

function platformPath(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === 'win32' ? path.win32 : path.posix;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function foldKey(value: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? value.toLowerCase() : value;
}

/** 平台语义下的绝对路径判定（不读盘）。 */
export function isAbsoluteWorkspacePath(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '') return false;
  return platformPath(platform).isAbsolute(trimmed);
}

/**
 * 词法规范化：trim → 平台绝对校验（非绝对抛 WorkspaceInputError）→ path.resolve → 去尾部分隔符。
 * 根路径（`C:\`、`/`）保留分隔符；不做 symlink 解析。
 */
export function normalizeWorkspacePath(
  raw: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new WorkspaceInputError('workspace 必须是非空绝对路径');
  }
  const trimmed = raw.trim();
  const impl = platformPath(platform);
  if (!impl.isAbsolute(trimmed)) {
    throw new WorkspaceInputError('workspace 必须是绝对路径');
  }
  let resolved = impl.resolve(trimmed);
  const root = impl.parse(resolved).root;
  while (resolved.length > root.length && resolved.endsWith(impl.sep)) {
    resolved = resolved.slice(0, -1);
  }
  return resolved;
}

/** 比较键：Windows 折叠小写，POSIX 原样（按平台语义）。 */
export function workspacePathKey(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = normalizeWorkspacePath(value, platform);
  return foldKey(normalized, platform);
}

/**
 * 校验调用方传入的 `workspace`（plan §2.3）：
 * - 非字符串 / trim 后空 → `workspace 必须是非空绝对路径`；
 * - 非绝对 → `workspace 必须是绝对路径`；
 * - 不存在或不是目录 → `workspace 目录不存在或不是目录`；
 * 返回规范化后的绝对路径（`cn` 字段 `path`，并保留 `workspace` 兼容别名）。
 */
export function validateWorkspaceInput(
  raw: unknown,
  platform: NodeJS.Platform = process.platform,
  io?: {
    exists?: (file: string) => boolean;
    stat?: (file: string) => { isDirectory(): boolean };
  },
): WorkspacePathValidation {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, message: 'workspace 必须是非空绝对路径' };
  }
  const trimmed = raw.trim();
  if (!isAbsoluteWorkspacePath(trimmed, platform)) {
    return { ok: false, message: 'workspace 必须是绝对路径' };
  }
  const normalized = normalizeWorkspacePath(trimmed, platform);
  const exists = io?.exists ?? existsSync;
  if (!exists(normalized)) {
    return { ok: false, message: 'workspace 目录不存在或不是目录' };
  }
  const stat = io?.stat ?? ((file: string) => statSync(file));
  let info: { isDirectory(): boolean };
  try {
    info = stat(normalized);
  } catch {
    return { ok: false, message: 'workspace 目录不存在或不是目录' };
  }
  if (!info.isDirectory()) {
    return { ok: false, message: 'workspace 目录不存在或不是目录' };
  }
  return { ok: true, path: normalized };
}

/** 兼容旧命名别名。 */
export const validateWorkspacePath = validateWorkspaceInput;

/**
 * 查找命中工作区的映射：路径等于或位于映射路径之下即命中，取最长前缀（按路径段比较）。
 * 返回原始映射对象引用；未命中返回 undefined。
 */
export function matchWorkspaceMapping(
  mappings: readonly WorkspaceEntry[],
  workspacePath: string,
  options: { platform?: NodeJS.Platform } = {},
): WorkspaceEntry | undefined {
  const platform = options.platform ?? process.platform;
  const impl = platformPath(platform);
  let target: string;
  try {
    target = normalizeWorkspacePath(workspacePath, platform);
  } catch {
    return undefined;
  }
  const targetKey = foldKey(target, platform);
  let best: WorkspaceEntry | undefined;
  let bestLength = -1;
  for (const mapping of mappings) {
    if (!mapping || typeof mapping.path !== 'string' || mapping.path.trim() === '') continue;
    let normalized: string;
    try {
      normalized = normalizeWorkspacePath(mapping.path, platform);
    } catch {
      continue;
    }
    const base = foldKey(normalized, platform);
    const relative = impl.relative(base, targetKey);
    if (relative !== '') {
      if (impl.isAbsolute(relative)) continue;
      if (relative === '..' || relative.startsWith(`..${impl.sep}`)) continue;
    }
    if (base.length > bestLength) {
      best = mapping;
      bestLength = base.length;
    }
  }
  return best;
}

/** 读取并宽松解析映射文件；非法条目忽略并记录警告。读失败（非 ENOENT）抛 EUNAVAILABLE。 */
export function readWorkspacesDocument(
  file: string,
  options: WorkspacesReadOptions = {},
): WorkspacesReadResult {
  const ops = options.fs ?? nodeFileOps;
  const platform = options.platform ?? process.platform;
  const warnings: string[] = [];
  const warn = (message: string): void => {
    const line = `[workspaces] ${message}`;
    warnings.push(line);
    options.log?.(line);
  };
  const empty: WorkspacesDocument = { version: WORKSPACES_VERSION, workspaces: [] };
  if (!ops.exists(file)) {
    return { document: empty, digest: digestOf(''), exists: false, warnings, text: '' };
  }
  let text: string;
  try {
    text = ops.readText(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { document: empty, digest: digestOf(''), exists: false, warnings, text: '' };
    }
    throw new SettingsError(
      `工作区映射读取失败：无法读取 ${path.basename(file)}。原因：${code ?? (error instanceof Error ? error.message : String(error))}。`,
      { code: 'EUNAVAILABLE', cause: error, details: { file } },
    );
  }
  const digest = digestOf(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    warn(`${path.basename(file)} 不是合法 JSON；按空映射处理`);
    return { document: empty, digest, exists: true, warnings, text };
  }
  if (!isPlainObject(parsed)) {
    warn(`${path.basename(file)} 需为 JSON 对象；按空映射处理`);
    return { document: empty, digest, exists: true, warnings, text };
  }
  if (parsed.version !== WORKSPACES_VERSION) {
    warn(`${path.basename(file)} version 非法（需为 ${WORKSPACES_VERSION}）；按空映射处理`);
    return { document: empty, digest, exists: true, warnings, text };
  }
  const rawList = parsed.workspaces;
  if (!Array.isArray(rawList)) {
    warn(`${path.basename(file)} workspaces 需为数组；按空映射处理`);
    return { document: empty, digest, exists: true, warnings, text };
  }
  const workspaces: WorkspaceEntry[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < rawList.length; index += 1) {
    const entry: unknown = rawList[index];
    const label = `workspaces[${index}]`;
    if (!isPlainObject(entry)) {
      warn(`${label} 非法：应为对象；已忽略`);
      continue;
    }
    const rawPath = entry.path;
    if (typeof rawPath !== 'string' || rawPath.trim() === '') {
      warn(`${label}.path 需为非空绝对路径；已忽略`);
      continue;
    }
    let normalized: string;
    try {
      if (!isAbsoluteWorkspacePath(rawPath, platform)) {
        warn(`${label}.path 需为非空绝对路径；已忽略`);
        continue;
      }
      normalized = normalizeWorkspacePath(rawPath, platform);
    } catch {
      warn(`${label}.path 需为非空绝对路径；已忽略`);
      continue;
    }
    const rawGroup = entry.group;
    if (typeof rawGroup !== 'string' || rawGroup.trim() === '') {
      warn(`${label}.group 需为非空字符串；已忽略`);
      continue;
    }
    const key = foldKey(normalized, platform);
    if (seen.has(key)) {
      warn(`${label}.path 与已有条目重复（${normalized}）；已忽略`);
      continue;
    }
    seen.add(key);
    workspaces.push({ path: normalized, group: rawGroup.trim() });
  }
  return {
    document: { version: WORKSPACES_VERSION, workspaces },
    digest,
    exists: true,
    warnings,
    text,
  };
}

/**
 * 严格校验保存输入 `workspaces[]`：每项只允许 `{path, group}`；路径绝对且规范化后不重复；
 * 组若提供 knownGroups 则必须存在。返回字段级错误（空数组 = 通过）。
 */
export function validateWorkspaces(
  raw: unknown,
  options: WorkspacesValidationOptions = {},
): WorkspacesValidationResult {
  const platform = options.platform ?? process.platform;
  const errors: FieldError[] = [];
  const workspaces: WorkspaceEntry[] = [];
  if (!Array.isArray(raw)) {
    errors.push({ path: 'workspaces', message: 'workspaces 需为数组' });
    return { workspaces, errors };
  }
  const known = options.knownGroups === undefined
    ? undefined
    : options.knownGroups instanceof Set
      ? options.knownGroups
      : new Set(options.knownGroups);
  const knownList = known === undefined
    ? []
    : known instanceof Set
      ? [...known]
      : [...options.knownGroups as readonly string[]];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const entry: unknown = raw[index];
    const label = `workspaces[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push({ path: label, message: `${label} 需为对象（path/group）` });
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'path' && key !== 'group') {
        errors.push({ path: `${label}.${key}`, message: `未知字段：${label}.${key}` });
      }
    }
    const rawPath = entry.path;
    let normalized: string | undefined;
    if (typeof rawPath !== 'string' || rawPath.trim() === '') {
      errors.push({ path: `${label}.path`, message: 'path 需为非空绝对路径' });
    } else {
      const trimmed = rawPath.trim();
      if (!platformPath(platform).isAbsolute(trimmed)) {
        errors.push({ path: `${label}.path`, message: `path 需为绝对路径：${trimmed}` });
      } else {
        normalized = normalizeWorkspacePath(trimmed, platform);
        const key = foldKey(normalized, platform);
        if (seen.has(key)) {
          errors.push({ path: `${label}.path`, message: `路径重复（规范化后相同）：${normalized}` });
        } else {
          seen.add(key);
        }
      }
    }
    const rawGroup = entry.group;
    let group: string | undefined;
    if (typeof rawGroup !== 'string' || rawGroup.trim() === '') {
      errors.push({ path: `${label}.group`, message: 'group 需为非空字符串' });
    } else {
      group = rawGroup.trim();
      if (known !== undefined && !known.has(group)) {
        errors.push({
          path: `${label}.group`,
          message: `组不存在：${group}（可用：${knownList.join(', ') || '无'}）`,
        });
      }
    }
    if (normalized !== undefined && group !== undefined) {
      workspaces.push({ path: normalized, group });
    }
  }
  return { workspaces, errors };
}

/** canonical 序列化：2 空格缩进 + 尾换行（与 config.json 同口径）。 */
export function serializeWorkspaces(document: WorkspacesDocument): string {
  return serializeConfig({
    version: WORKSPACES_VERSION,
    workspaces: document.workspaces.map((entry) => ({ path: entry.path, group: entry.group })),
  });
}

/** 原子写映射文件；失败时原文件保持不变（临时文件由 writeConfigAtomic 清理）。 */
export function writeWorkspacesDocument(
  file: string,
  workspaces: readonly WorkspaceEntry[],
  options: { fs?: FileOps; timers?: TimerApi } = {},
): { text: string; digest: string } {
  const text = serializeWorkspaces({ version: WORKSPACES_VERSION, workspaces: [...workspaces] });
  writeConfigAtomic(file, text, {
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    timers: options.timers ?? systemTimers,
  });
  return { text, digest: digestOf(text) };
}

/** 保存失败的字段错误工厂（供门面复用）。 */
export function workspacesInvalidError(message: string, fields: readonly FieldError[]): SettingsError {
  return new SettingsError(message, { code: 'EINVALID', fields });
}

const DIGEST_PATTERN = /^[0-9a-f]{16}$/;

/**
 * 映射存储（plan §3.1）：view / save / resolve。构造期零 IO（不读文件、不建目录）。
 */
export class WorkspacesStore {
  readonly file: string;
  private readonly fs: FileOps;
  private readonly timers: TimerApi;
  private readonly platform: NodeJS.Platform;
  private readonly log: (line: string) => void;
  private readonly config?: WorkspaceConfigStore;

  constructor(options: WorkspacesStoreOptions) {
    this.file = options.file;
    this.fs = options.fs ?? nodeFileOps;
    this.timers = options.timers ?? systemTimers;
    this.platform = options.platform ?? process.platform;
    this.log = options.log ?? (() => undefined);
    this.config = options.config;
  }

  private centralizedRead(): WorkspacesReadResult {
    const mappings = this.config!.read().mappings.map(item => ({ path: item.path, group: item.group }));
    const document = { version: WORKSPACES_VERSION, workspaces: mappings };
    const text = serializeWorkspaces(document);
    return { document, digest: digestOf(text), exists: this.config!.exists(), warnings: [], text };
  }

  /** 只读视图（不写盘、不建目录）；非法内容按空映射 + 警告。 */
  view(): WorkspacesView {
    if (this.config) {
      const read = this.centralizedRead();
      return { version: WORKSPACES_VERSION, workspaces: read.document.workspaces, digest: read.digest };
    }
    const read = readWorkspacesDocument(this.file, {
      fs: this.fs,
      platform: this.platform,
      log: this.log,
    });
    return {
      version: WORKSPACES_VERSION,
      workspaces: read.document.workspaces,
      digest: read.digest,
    };
  }

  /**
   * 保存：字段校验 + 乐观锁 + 原子写；返回新视图（digest = 新文本摘要）。
   * `sourceIds` 为当前配置中的 source id（只判存在性，不判 enabled）。
   */
  save(input: unknown, sourceIds: ReadonlySet<string> | readonly string[]): WorkspacesView {
    if (!isPlainObject(input)) {
      throw workspacesInvalidError('工作区映射保存失败：请求体需为对象。', [
        { path: '', message: '请求体需为对象' },
      ]);
    }
    const raw = input;
    const fields: FieldError[] = [];
    for (const key of Object.keys(raw)) {
      if (key !== 'workspaces' && key !== 'expectedDigest') {
        fields.push({ path: key, message: `未知字段：${key}` });
      }
    }
    const rawDigest = raw.expectedDigest;
    if (rawDigest === undefined || rawDigest === null) {
      fields.push({ path: 'expectedDigest', message: 'expectedDigest 必填' });
    } else if (typeof rawDigest !== 'string' || !DIGEST_PATTERN.test(rawDigest)) {
      fields.push({ path: 'expectedDigest', message: 'expectedDigest 需为 16 位小写十六进制' });
    }
    if (!('workspaces' in raw)) {
      fields.push({ path: 'workspaces', message: 'workspaces 必填' });
    } else if (!Array.isArray(raw.workspaces)) {
      fields.push({ path: 'workspaces', message: 'workspaces 需为数组' });
    }
    if (fields.length > 0) {
      throw workspacesInvalidError('工作区映射保存失败：请求体校验未通过。', fields);
    }
    const known = sourceIds instanceof Set ? sourceIds : new Set(sourceIds);
    const checked = validateWorkspaces(raw.workspaces, {
      platform: this.platform,
      knownGroups: known,
    });
    if (checked.errors.length > 0) {
      throw workspacesInvalidError('工作区映射保存失败：字段校验未通过。', checked.errors);
    }
    const current = this.config ? this.centralizedRead() : readWorkspacesDocument(this.file, {
      fs: this.fs,
      platform: this.platform,
      log: this.log,
    });
    const expectedDigest = raw.expectedDigest as string;
    if (expectedDigest !== current.digest) {
      throw new SettingsError('工作区映射保存失败：映射文件已被其它页面或进程修改，请刷新后重试。', {
        code: 'ECONFLICT',
        fields: [{ path: 'expectedDigest', message: `digest 不一致：期望 ${expectedDigest}，当前 ${current.digest}` }],
      });
    }
    const written = this.config
      ? (() => {
          const text = serializeWorkspaces({ version: WORKSPACES_VERSION, workspaces: checked.workspaces });
          this.config!.update(document => ({ ...document, mappings: checked.workspaces }));
          return { text, digest: digestOf(text) };
        })()
      : writeWorkspacesDocument(this.file, checked.workspaces, { fs: this.fs, timers: this.timers });
    this.log(`[workspaces] saved count=${checked.workspaces.length}`);
    return { version: WORKSPACES_VERSION, workspaces: checked.workspaces, digest: written.digest };
  }

  /**
   * 运行期解析：最长前缀匹配；group 不存在（source 已删除）→ undefined + 警告。
   * `sources` 只用于判断 group 存在性（disabled source 仍算存在）。
   */
  resolve(
    workspacePath: string,
    sources: readonly { id: string }[],
  ): WorkspaceEntry | undefined {
    if (!isAbsoluteWorkspacePath(workspacePath, this.platform)) return undefined;
    let normalized: string;
    try {
      normalized = normalizeWorkspacePath(workspacePath, this.platform);
    } catch {
      return undefined;
    }
    const read = this.config ? this.centralizedRead() : readWorkspacesDocument(this.file, {
      fs: this.fs,
      platform: this.platform,
      log: this.log,
    });
    const mapping = matchWorkspaceMapping(read.document.workspaces, normalized, {
      platform: this.platform,
    });
    if (mapping === undefined) return undefined;
    const ids = new Set(sources.map((source) => source.id));
    if (!ids.has(mapping.group)) {
      this.log(
        `[workspaces] 工作区映射引用的组不存在（source 已删除）：path=${mapping.path} group=${mapping.group}`,
      );
      return undefined;
    }
    return mapping;
  }
}
