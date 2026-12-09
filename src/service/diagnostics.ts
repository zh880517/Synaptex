/**
 * 只读诊断门面（P4）：把「进程内日志缓冲」与「托盘的日志文件尾部」整理成 HTTP 视图。
 *
 * P4-A 只实现 `logs()` / `fileLog()`；导出（`exportConfig`）与备份（`backups`/`backupFile`）在
 * P4-B/C 落到本文件（同一门面，不另立文件）。
 *
 * 三条硬约束：
 * 1. **只读、零写**：绝不 `mkdir`、绝不创建/删除/截断 `<dataDir>/logs` 与任何文件；
 *    不存在就是 `exists:false`（不假装、不补建）。
 * 2. **不抛**：`readdir/lstat/open/read` 的任何异常都降级成 `warnings` / `exists:false`（诊断面不 500）；
 *    只有**请求参数非法**（`name` 不在白名单）才抛 `SettingsError{EINVALID}` → 路由 400。
 * 3. **有界**：单文件只读最后 64KB、最多 200 行、单行 ≤300 字符（`redactLogText`）。
 */
import { lstatSync, closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, constants } from 'node:fs';
import path from 'node:path';
import { isStrictlyInside, serializeConfig } from '../settings/config-store.js';
import type { ConfigBackupInfo } from '../settings/config-store.js';
import { isSensitivePath, redactUrlUserinfo } from '../settings/diff.js';
import { SettingsError } from '../settings/errors.js';
import {
  clampLogLimit,
  LOG_VIEW_MAX_BYTES,
  redactLogText,
} from './log-buffer.js';
import type { LogBuffer, LogEntry } from './log-buffer.js';

/** 日志子目录名（与 `src/server/overview.ts` 的 `LOGS_DIR_NAME` **同值**，两处各自持有以避免 server↔service 运行期依赖）。 */
export const LOGS_DIR_NAME = 'logs';
/** 托盘的三个日志文件名（`tray-host/synaptex-tray.ps1` 的 `LogFileName`/`ServiceOutName`/`ServiceErrName`）。 */
export const TRAY_LOG_FILE_NAMES = ['tray.log', 'service.out.log', 'service.err.log'] as const;
export type LogFileName = (typeof TRAY_LOG_FILE_NAMES)[number];
/** 单文件尾部读取字节上限。 */
export const LOG_FILE_TAIL_BYTES = 64 * 1024;
/** 单文件尾部行数上限（= `LOG_VIEW_LIMIT_MAX`，两者同口径）。 */
export const LOG_FILE_TAIL_LINES = 200;
/** `logs().files` 固定条数（= 白名单名字数量）。 */
export const LOGS_VIEW_FILE_MAX = 3;
/** P4-B：在线导出的体积上限（导出文本 / 单个备份的 UTF-8 字节；超过 → 400 `EINVALID`）。 */
export const CONFIG_EXPORT_MAX_BYTES = 1024 * 1024;
/** P4-C：备份列表最多返回条数（磁盘上更多仍在，可按下名下载）。 */
export const BACKUPS_VIEW_MAX = 200;

/** P4-B：导出视图（**纯文本**，不是 JSON 信封；路由按 `content-disposition` 附件下发）。 */
export interface ConfigExportView {
  readonly name: 'config.json';
  readonly text: string;
  readonly byteLength: number;
}

/** P4-B：导出所需的只读快照（路由从 `deps.settings.snapshot()` 取，门面不自己读盘）。 */
export interface ExportSnapshot {
  readonly exists: boolean;
  readonly invalid: readonly { readonly path: string; readonly message: string }[];
  readonly raw?: unknown;
}

/** P4-C：备份列表项（**不含** `path`，也不含内容）。 */
export interface BackupViewItem {
  readonly name: string;
  /** ISO；优先由文件名里的 `.bak-<UTC14>` 解析，解析失败回落 `mtimeMs`。 */
  readonly createdAt: string;
  readonly size: number;
}

/** P4-C：单个备份的**原样字节**（人工恢复要用，不能脱敏/重排）。 */
export interface BackupFileView {
  readonly name: string;
  readonly bytes: Buffer;
  readonly size: number;
}

/** `lstat` 结果（不跟随符号链接）：`isSymbolicLink` 用于拒绝「`logs/` 被换成链接」的读取路径。 */
export interface DiagnosticsStat {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  readonly size: number;
}

/** 极窄只读 fs（**不复用** `FileOps`：它没有 `lstat` 与有界随机读，且带写事务原语）。 */
export interface DiagnosticsFs {
  /** 列目录；失败返回 `undefined`（不抛，调用方转 warning）。 */
  readdir(dir: string): string[] | undefined;
  /** `lstat`（不跟随符号链接）：`undefined` = 不存在或不可判定。 */
  lstat(file: string): DiagnosticsStat | undefined;
  /**
   * 真实路径（解析全部符号链接/junction）；`undefined` = 解析失败。
   * 打开后用它做包含校验，堵「父目录被换成链接」的读取路径（F1）。
   */
  realpath(file: string): string | undefined;
  /** 只读打开并暴露有界随机读；`undefined` = 打开失败（ENOENT/EISDIR/EPERM…）。 */
  openTail(file: string): TailReader | undefined;
  /**
   * 读整个文件（P4-C 备份下载：**字节保真**，不做文本转换）。
   * 传 `maxBytes` 时是**有界读**：最多读 `maxBytes + 1` 字节（文件更大时返回 `maxBytes + 1` 字节，
   * 由调用方判定「超限」）——避免 stat→read 竞态把超大文件全量读进内存（P4-C F1）。失败**抛**，调用方转 503。
   */
  readFile(file: string, maxBytes?: number): Buffer;
  /** `stat`（P4-C：下载前复核体积，防列表过期）；失败**抛**，调用方按不可用处理。 */
  statFile(file: string): { mtimeMs: number; size: number };
}

export interface TailReader {
  /** `fstat` 得到的字节数。 */
  readonly size: number;
  /** 从 `from` 起读最多 `length` 字节；返回实际读到的字节（短读按实际返回）。 */
  read(from: number, length: number): Buffer;
  close(): void;
}

export interface LogsFileMeta {
  readonly name: LogFileName;
  readonly exists: boolean;
  readonly sizeBytes: number;
}

export interface LogsBufferView {
  readonly source: 'buffer';
  readonly lines: LogEntry[];
  readonly limit: number;
  readonly total: number;
  readonly dropped: number;
  readonly truncated: boolean;
  readonly files: LogsFileMeta[];
  readonly warnings: string[];
}

export interface LogsFileView {
  readonly source: 'file';
  /** 请求的 name（已在白名单内，原样回显）。 */
  readonly name: string;
  readonly exists: boolean;
  readonly sizeBytes: number;
  /** 原始文本行（已 `redactLogText` 清洗/截断）。 */
  readonly lines: string[];
  readonly limit: number;
  readonly truncated: boolean;
  readonly warnings: string[];
}

export interface DiagnosticsDeps {
  dataDir: string;
  buffer: LogBuffer;
  fs?: DiagnosticsFs;
  /** 测试覆盖尾部读取上限。 */
  fileTailBytes?: number;
}

export interface Diagnostics {
  logs(options?: { limit?: unknown }): LogsBufferView;
  fileLog(input: { name: unknown; limit?: unknown }): LogsFileView;
  /** P4-B：脱敏配置导出（只读、不落盘）；`!exists`/语法错 → `EUNAVAILABLE`，>1MiB → `EINVALID`。 */
  exportConfig(snapshot: ExportSnapshot): ConfigExportView;
  /** P4-C：备份列表（**裸数组**、倒序、≤200、不含 path/内容）。 */
  backups(list: readonly ConfigBackupInfo[]): BackupViewItem[];
  /** P4-C：单个备份的**原样字节**；名单外/穿越/非普通文件/过大 → `EINVALID`，读失败 → `EUNAVAILABLE`。 */
  backupFile(input: { name: unknown; list: readonly ConfigBackupInfo[] }): BackupFileView;
}

/**
 * P4-B：配置树脱敏（**唯一实现**，深度递归）。
 *
 * - 键命中 `settings/diff.ts#isSensitivePath`（`memoryTools[*].headers/env.*`、`key/secret/token/password…`）→ `'***'`；
 * - 字符串值走 `redactUrlUserinfo`（`//u:p@` → `//***@`，URL 解析失败也走正则兜底）；
 * - 数组逐元素递归（路径带 `[i]`，保证 `memoryTools[0].headers.TOKEN` 这类路径能命中）；
 * - `number`/`boolean`/`null` 原样；**保留** `llm.apiKeyEnv`、`llm.baseUrl`、`openviking.*`、`gateway.*`、`answer.*`；
 * - **键集不增不减**：输出对象用 `Object.create(null)`，`__proto__` 作为 own 数据键保留（F1，不污染原型）；
 * - **有界**：深度 > `DEEP_REDACT_MAX_DEPTH` 或出现环（`WeakSet`）→ `EINVALID`（400），不抛 RangeError（F2）。
 */
const DEEP_REDACT_MAX_DEPTH = 64;

function deepRedact(
  raw: unknown,
  prefix = '',
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (raw === null || typeof raw !== 'object') {
    return typeof raw === 'string' ? redactUrlUserinfo(raw) : raw;
  }
  if (depth > DEEP_REDACT_MAX_DEPTH) {
    throw new SettingsError(`配置层级过深（>${DEEP_REDACT_MAX_DEPTH} 层），拒绝导出。`, { code: 'EINVALID' });
  }
  const container = raw as object;
  if (seen.has(container)) {
    throw new SettingsError('配置存在循环引用，拒绝导出。', { code: 'EINVALID' });
  }
  seen.add(container);
  if (Array.isArray(raw)) {
    return raw.map((item, index) => deepRedact(item, `${prefix}[${index}]`, depth + 1, seen));
  }
  const source = raw as Record<string, unknown>;
  // F1：`Object.create(null)` —— `__proto__` 走 own 数据键，既保留键集又不会写原型。
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    const childPath = prefix === '' ? key : `${prefix}.${key}`;
    if (isSensitivePath(childPath)) {
      out[key] = '***';
      continue;
    }
    out[key] = deepRedact(source[key], childPath, depth + 1, seen);
  }
  return out;
}

/** 备份文件名里的 `.bak-<UTC14>[-n]`（与 `config-store.ts#utcStamp` 同口径：`yyyyMMddHHmmss`）。 */
const BACKUP_STAMP = /\.bak-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:-\d+)?$/;

/**
 * 备份名闸门（**列表与下载共用**，P4-C F3 / P4-D F4）：
 * 只接受「纯 ASCII 可打印、不含双引号、是 basename、无 `\`、无 `..`」的名字。
 * 列表侧用它过滤掉「点了也必 400」的条目；下载侧用它给 400。
 */
function isSafeBackupName(name: unknown): name is string {
  if (typeof name !== 'string' || name === '') return false;
  if (path.basename(name) !== name) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return false;
  return /^[\x20-\x7e]+$/.test(name) && !name.includes('"');
}

/**
 * P4-C：备份的完成时间 —— **优先解析文件名 UTC 戳**（`Date.UTC`），解析失败/非法日期回落 `mtimeMs`。
 * 同秒的 `-2`/`-3` 备份因此共享同一 `createdAt`，排序再由 name 决定（plan §6.4）。
 */
function createdAtOf(item: ConfigBackupInfo): string {
  const match = BACKUP_STAMP.exec(item.name);
  if (match !== null) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const at = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    // F2：回读**全部**分量（含时分秒）—— `Date.UTC` 会把 99 分归一化成 39 分，
    // 只比年月日会把 `20261231229959` 当成合法时间伪造 createdAt。
    if (
      Number.isFinite(at.getTime())
      && at.getUTCFullYear() === year
      && at.getUTCMonth() + 1 === month
      && at.getUTCDate() === day
      && at.getUTCHours() === hour
      && at.getUTCMinutes() === minute
      && at.getUTCSeconds() === second
    ) {
      return at.toISOString();
    }
  }
  return new Date(Math.trunc(item.mtimeMs)).toISOString();
}

const WHITELIST: ReadonlySet<string> = new Set(TRAY_LOG_FILE_NAMES);

/** POSIX 的 `O_NOFOLLOW`；Windows 没有该常量（按 0，改由打开后的 realpath 校验兜底）。 */
const NO_FOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;

/** 日志目录状态：`missing` = 正常（serve 模式没有 `logs/`），`unusable` = 存在但不是真目录/越界。 */
type LogsDirState = 'ok' | 'missing' | 'unusable';

/** 目录不可用的固定 warning（符号链接/junction/非目录：一律不读）。 */
const LOGS_DIR_UNUSABLE = '日志目录不可用（符号链接/非目录）';
/** 真实路径锚定失败（`logs/` 解析到 `<dataDir>` 之外 —— 典型是父目录被换成链接）。 */
const LOGS_DIR_OUTSIDE = '日志目录越界（链接指向外部）';
/** `realpath(dataDir)` 不可得时的降级提示：此时**直接拒绝文件读取**（不把外部当内部）。 */
const DATA_DIR_UNRESOLVED = '数据目录真实路径不可解析（已拒绝文件读取）';

/** 目录锚定结果（F6：所有判据都以**真实数据根** `realRoot` 为基准，不以可变的 `realLogsDir` 为根）。 */
interface DirAnchor {
  readonly state: LogsDirState;
  /** `unusable` 的原因；`missing` 时无。 */
  readonly warning?: string;
  /** `realpath(dataDir)`：**唯一可信的根**；不可解析时直接判 `unusable`，不做词法降级读取。 */
  readonly realRoot?: string;
  /** `realpath(<dataDir>/logs)`，仅在 `state === 'ok'` 时有值。 */
  readonly realLogs?: string;
}

/** 只在 `finally` 关闭：Node `close` 即使抛错也不能吞掉前面的读取结果。 */
function closeQuietly(reader: TailReader | undefined): void {
  try {
    reader?.close();
  } catch {
    // ignore：关闭失败不影响已读到的内容。
  }
}

/** 默认实现：全部吞异常并返回 `undefined`（接口契约就是「失败即 undefined」）。 */
const nodeDiagnosticsFs: DiagnosticsFs = {
  readdir(dir: string): string[] | undefined {
    try {
      return readdirSync(dir);
    } catch {
      return undefined;
    }
  },
  lstat(file: string): DiagnosticsStat | undefined {
    try {
      const stats = lstatSync(file);
      return {
        isFile: stats.isFile(),
        isDirectory: stats.isDirectory(),
        isSymbolicLink: stats.isSymbolicLink(),
        size: stats.size,
      };
    } catch {
      return undefined;
    }
  },
  realpath(file: string): string | undefined {
    try {
      return realpathSync(file);
    } catch {
      return undefined;
    }
  },
  openTail(file: string): TailReader | undefined {
    let fd: number;
    try {
      // F1：POSIX 用 O_NOFOLLOW 拒绝「最终文件是符号链接」；Windows 无此常量（按 0）。
      fd = openSync(file, constants.O_RDONLY | NO_FOLLOW);
    } catch {
      return undefined;
    }
    let size: number;
    try {
      const stats = fstatSync(fd);
      // 打开后再确认一次是普通文件（防 EISDIR / 设备 / 打开瞬间被替换）。
      if (!stats.isFile()) {
        closeSync(fd);
        return undefined;
      }
      size = stats.size;
    } catch {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      return undefined;
    }
    let closed = false;
    return {
      size,
      read(from: number, length: number): Buffer {
        const buffer = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
          const read = readSync(fd, buffer, offset, length - offset, from + offset);
          if (read <= 0) break;
          offset += read;
        }
        return offset === length ? buffer : buffer.subarray(0, offset);
      },
      close(): void {
        if (closed) return;
        closed = true;
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      },
    };
  },
  readFile(file: string, maxBytes?: number): Buffer {
    // 字节保真：不做 utf8 转换（备份要能原样写回）。失败**抛**，由 `backupFile` 转 503。
    if (maxBytes === undefined) return readFileSync(file);
    // F1：有界读 —— 最多 `maxBytes + 1` 字节，调用方据此判定「超限」，不会把超大文件读进内存。
    const cap = Math.max(0, Math.trunc(maxBytes)) + 1;
    const fd = openSync(file, 'r');
    try {
      const stats = fstatSync(fd);
      const size = Math.min(Math.max(0, stats.size), cap);
      const buffer = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const read = readSync(fd, buffer, offset, size - offset, offset);
        if (read <= 0) break;
        offset += read;
      }
      return offset === size ? buffer : buffer.subarray(0, offset);
    } finally {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  },
  statFile(file: string): { mtimeMs: number; size: number } {
    const stats = statSync(file);
    return { mtimeMs: stats.mtimeMs, size: stats.size };
  },
};

/** 注入值钳位：非法/非正 → 默认 64KB；永远不超过 `LOG_FILE_TAIL_BYTES`。 */
function tailCapOf(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return LOG_FILE_TAIL_BYTES;
  const truncated = Math.trunc(raw);
  if (truncated <= 0) return LOG_FILE_TAIL_BYTES;
  return Math.min(LOG_FILE_TAIL_BYTES, truncated);
}

function safeCall<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}

/** 名字守卫：非法（缺省/非白名单/含路径）→ `SettingsError{EINVALID}`；返回规范化后的名字。 */
function requireLogName(raw: unknown): LogFileName {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (name === '') {
    throw new SettingsError('日志文件名不合法：name 不能为空。', {
      code: 'EINVALID',
      fields: [{ path: 'name', message: 'name 不能为空' }],
    });
  }
  if (path.basename(name) !== name || !WHITELIST.has(name)) {
    throw new SettingsError(
      `日志文件名不合法：name 只能是 ${TRAY_LOG_FILE_NAMES.join(' / ')}（不接受路径）。`,
      {
        code: 'EINVALID',
        fields: [{ path: 'name', message: `name 只能是 ${TRAY_LOG_FILE_NAMES.join(' / ')}` }],
      },
    );
  }
  return name as LogFileName;
}

/**
 * 创建只读诊断门面。**构造期零 IO**：只做 `path.resolve`/`path.join` 与越界守卫；
 * 首个请求才 `lstat/realpath/readdir/open`。
 *
 * 目录可用性（F1）：`<dataDir>/logs` 若存在且是**符号链接/junction 或非目录**，一律视为不可用
 * （三文件 `exists:false` + warning，**不** readdir/openTail）——词法 `isStrictlyInside` 挡不住
 * 「父目录被换成链接」的读取路径。
 */
export function createDiagnostics(deps: DiagnosticsDeps): Diagnostics {
  const dataDir = path.resolve(deps.dataDir);
  const logsDir = path.join(dataDir, LOGS_DIR_NAME);
  const insideLogsDir = isStrictlyInside(dataDir, logsDir);
  const fs = deps.fs ?? nodeDiagnosticsFs;
  const fileTailBytes = tailCapOf(deps.fileTailBytes);

  /**
   * 每请求现算的目录锚定（不缓存：目录可能在运行期被替换，缓存反而制造 TOCTOU 窗口）。
   *
   * F6：判据以**真实数据根** `realRoot = realpath(dataDir)` 为基准 —— 不能以 `realpath(logsDir)` 为根，
   * 否则父目录被换成外部链接时「logs 与 file 同指外部」会自洽通过。
   */
  const anchorLogsDir = (): DirAnchor => {
    if (!insideLogsDir) return { state: 'unusable', warning: '日志目录越界，已跳过文件信息' };
    const meta = safeCall(() => fs.lstat(logsDir));
    if (meta === undefined) return { state: 'missing' };
    if (meta.isSymbolicLink === true || meta.isDirectory !== true) {
      return { state: 'unusable', warning: LOGS_DIR_UNUSABLE };
    }
    const resolved = safeCall(() => fs.realpath(dataDir));
    // F9：数据根不可解析 → 直接拒绝读取（**不做**词法根降级：词法根无法证明「不在外部」）。
    if (resolved === undefined) return { state: 'unusable', warning: DATA_DIR_UNRESOLVED };
    const realRoot = resolved;
    const realLogs = safeCall(() => fs.realpath(logsDir));
    const expected = path.join(realRoot, LOGS_DIR_NAME);
    if (realLogs === undefined || realLogs !== expected || !isStrictlyInside(realRoot, realLogs)) {
      return { state: 'unusable', warning: LOGS_DIR_OUTSIDE };
    }
    return { state: 'ok', realRoot, realLogs };
  };

  const metaOf = (name: LogFileName): LogsFileMeta => {
    const meta = safeCall(() => fs.lstat(path.join(logsDir, name)));
    return meta === undefined
      ? { name, exists: false, sizeBytes: 0 }
      : { name, exists: true, sizeBytes: meta.size };
  };

  return {
    logs(options: { limit?: unknown } = {}): LogsBufferView {
      const snapshot = deps.buffer.snapshot(options.limit);
      const warnings: string[] = [];
      const files: LogsFileMeta[] = [];
      const anchor = anchorLogsDir();
      if (anchor.warning !== undefined) warnings.push(anchor.warning);
      if (anchor.state === 'ok') {
        const listed = safeCall(() => fs.readdir(logsDir));
        if (listed === undefined) warnings.push('日志目录不可读（可能是权限问题）');
        for (const name of TRAY_LOG_FILE_NAMES.slice(0, LOGS_VIEW_FILE_MAX)) {
          files.push(metaOf(name));
        }
      } else {
        // 不存在或不可用：不 readdir/不逐名 lstat（不可用时目录里的一切都不可信）。
        for (const name of TRAY_LOG_FILE_NAMES.slice(0, LOGS_VIEW_FILE_MAX)) {
          files.push({ name, exists: false, sizeBytes: 0 });
        }
      }
      return {
        source: 'buffer',
        lines: snapshot.lines,
        limit: snapshot.limit,
        total: snapshot.total,
        dropped: snapshot.dropped,
        truncated: snapshot.truncated,
        files,
        warnings,
      };
    },

    fileLog(input: { name: unknown; limit?: unknown }): LogsFileView {
      const name = requireLogName(input.name);
      const effectiveLimit = clampLogLimit(input.limit);
      const filePath = path.join(logsDir, name);
      if (!isStrictlyInside(dataDir, filePath)) {
        // 构造期已判，纯守卫：不可达时才走到这里。
        throw new SettingsError('日志文件名不合法：路径越界。', {
          code: 'EINVALID',
          fields: [{ path: 'name', message: 'name 越界' }],
        });
      }
      const empty = (patch: Partial<LogsFileView> = {}): LogsFileView => ({
        source: 'file',
        name,
        exists: false,
        sizeBytes: 0,
        lines: [],
        limit: effectiveLimit,
        truncated: false,
        warnings: [],
        ...patch,
      });
      const anchor = anchorLogsDir();
      if (anchor.state !== 'ok') {
        // 目录越界/符号链接/非目录：不 lstat 具体文件、不 openTail。
        return empty(anchor.warning === undefined ? {} : { warnings: [anchor.warning] });
      }
      const dirWarnings = anchor.warning === undefined ? [] : [anchor.warning];

      const meta = safeCall(() => fs.lstat(filePath));
      if (meta === undefined) return empty({ warnings: dirWarnings });
      if (meta.isFile !== true) {
        return empty({
          exists: true,
          sizeBytes: meta.size,
          warnings: [...dirWarnings, '不是普通文件（已跳过）'],
        });
      }
      if (meta.size <= 0) return empty({ exists: true, sizeBytes: 0, warnings: dirWarnings });

      const warnings = [...dirWarnings];
      const reader = safeCall(() => fs.openTail(filePath));
      if (reader === undefined) {
        // F3（Lead 裁决 C2）：`exists` 只由 lstat 决定，不谎报「不存在」。
        return empty({ exists: true, sizeBytes: meta.size, warnings: [...warnings, '打开失败（已跳过）'] });
      }
      try {
        // F6：打开后以**真实数据根**为锚复验（父目录在 lstat→open 之间被换成链接也会在这里拦住）。
        const realRoot = anchor.realRoot;
        const realLogsDir = anchor.realLogs;
        const realFile = safeCall(() => fs.realpath(filePath));
        if (
          realRoot === undefined
          || realLogsDir === undefined
          || realLogsDir !== path.join(realRoot, LOGS_DIR_NAME)
          || realFile === undefined
          || path.dirname(realFile) !== realLogsDir
          || !isStrictlyInside(realRoot, realFile)
        ) {
          return empty({
            exists: true,
            sizeBytes: meta.size,
            warnings: [...warnings, '路径校验失败（已跳过）'],
          });
        }
        const cap = Math.min(fileTailBytes, LOG_FILE_TAIL_BYTES);
        const size = Number.isFinite(reader.size) && reader.size >= 0 ? reader.size : meta.size;
        const from = Math.max(0, size - cap);
        const length = Math.min(cap, Math.max(0, size - from));
        const buffer = length === 0 ? Buffer.alloc(0) : reader.read(from, length);
        return parseTail(buffer, from, effectiveLimit, name, size, warnings);
      } catch {
        return empty({ exists: true, sizeBytes: meta.size, warnings: ['读取失败（已跳过）'] });
      } finally {
        closeQuietly(reader);
      }
    },

    exportConfig(snapshot: ExportSnapshot): ConfigExportView {
      // ① 配置不存在：503（不是 404 —— 依赖前置条件不满足）。
      if (snapshot.exists !== true) {
        throw new SettingsError('配置文件不存在（config.json 未创建），无法导出。', { code: 'EUNAVAILABLE' });
      }
      // ② JSON 语法错（validate.ts 对 parseError 恒给 path:''）：503，不导出 {} 冒充配置。
      //    字段级校验错（真实 path）不阻断导出 —— 文件可解析就照实脱敏导出。
      if (Array.isArray(snapshot.invalid) && snapshot.invalid.some((field) => field?.path === '')) {
        throw new SettingsError('配置文件不是合法 JSON 对象，无法导出。', { code: 'EUNAVAILABLE' });
      }
      // ③ 老假 deps 没有 raw：503（路由侧据此给固定文案）。
      if (snapshot.raw === undefined) {
        throw new SettingsError('配置快照缺少原始内容，无法导出。', { code: 'EUNAVAILABLE' });
      }
      // F2：超深/环（宿主注入）→ 400；`deepRedact` 自己会抛 EINVALID，这里再兜住意外的 RangeError。
      // 兜底文案**不含**「层级过深/循环引用」字样：那两句只属于确定性判据，避免用兜底掩盖判据失效。
      let text: string;
      try {
        text = serializeConfig(deepRedact(snapshot.raw));
      } catch (err) {
        if (err instanceof SettingsError) throw err;
        throw new SettingsError('配置内容无法序列化导出（结构异常）。', {
          code: 'EINVALID',
          cause: err,
        });
      }
      const byteLength = Buffer.byteLength(text, 'utf8');
      // ④ 体积上限：400（固定文案，不带 dataDir 路径）。
      if (byteLength > CONFIG_EXPORT_MAX_BYTES) {
        throw new SettingsError('配置文件过大（>1MB），拒绝在线导出。', { code: 'EINVALID' });
      }
      return { name: 'config.json', text, byteLength };
    },

    backups(list: readonly ConfigBackupInfo[]): BackupViewItem[] {
      const items = Array.isArray(list) ? list : [];
      const view = items
        // F4：列表与下载共用同一 name 闸门 —— 不然页面会生成「点必 400」的链接。
        .filter((item) => item !== null && typeof item === 'object' && isSafeBackupName(item.name))
        .map((item) => ({ name: item.name, createdAt: createdAtOf(item), size: item.size }));
      // 倒序：createdAt 降序；同刻按 name 降序（plan §6.4）；仅视图截断，磁盘上更多仍在。
      view.sort((left, right) => right.createdAt.localeCompare(left.createdAt)
        || right.name.localeCompare(left.name));
      return view.slice(0, BACKUPS_VIEW_MAX);
    },

    backupFile(input: { name: unknown; list: readonly ConfigBackupInfo[] }): BackupFileView {
      // ① 形状：必须是字符串且非空。
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (name === '') {
        throw new SettingsError('备份名不合法：name 不能为空。', {
          code: 'EINVALID',
          fields: [{ path: 'name', message: 'name 不能为空' }],
        });
      }
      // ② 不接受路径（`/`、`\`、`..`、非 basename）。
      if (path.basename(name) !== name || name.includes('/') || name.includes('\\') || name.includes('..')) {
        throw new SettingsError('备份名不合法：只接受备份文件名，不接受路径。', {
          code: 'EINVALID',
          fields: [{ path: 'name', message: 'name 只能是备份文件名' }],
        });
      }
      // ②b F3：只接受**可打印 ASCII** 且不含 `"` —— 名字会进 `content-disposition: filename="<name>"`，
      // 控制字符（CR/LF 注入）/引号/非 ASCII（Node header 只保证 latin1，emoji 会抛）必须在这里拒绝。
      // 与列表侧的 `isSafeBackupName` 同一判据（F4：列表不会出现「点必 400」的条目）。
      if (!isSafeBackupName(name)) {
        throw new SettingsError('备份名不合法：只接受可打印 ASCII 且不含双引号的备份名。', {
          code: 'EINVALID',
          fields: [{ path: 'name', message: 'name 含不允许的字符' }],
        });
      }
      // ③ 必须是 `listBackups()` 名单里的成员（成员相等，不是正则匹配）——天然排除穿越与不存在。
      const list = Array.isArray(input.list) ? input.list : [];
      if (!list.some((item) => item !== null && typeof item === 'object' && item.name === name)) {
        throw new SettingsError('备份名不合法或不存在。', {
          code: 'EINVALID',
          fields: [{ path: 'name', message: '名单里没有该备份' }],
        });
      }
      // ④ 路径守卫（不可达，纯防御）。
      const filePath = path.join(dataDir, name);
      if (!isStrictlyInside(dataDir, filePath)) {
        throw new SettingsError('备份名不合法：路径越界。', {
          code: 'EINVALID',
          fields: [{ path: 'name', message: 'name 越界' }],
        });
      }
      // ⑤ 必须是普通文件且非空（名单可能过期：磁盘上已被删除/换成目录）。
      const meta = safeCall(() => fs.lstat(filePath));
      if (meta === undefined || meta.isFile !== true || meta.size <= 0) {
        throw new SettingsError('备份不可用（不是普通文件或为空）。', {
          code: 'EINVALID',
          fields: [{ path: 'name', message: '备份不可用' }],
        });
      }
      // ⑥ 体积以**本次 stat** 为准（列表可能过期）；>1MiB → 400。
      const fresh = safeCall(() => fs.statFile(filePath));
      const size = fresh === undefined ? meta.size : fresh.size;
      if (size > CONFIG_EXPORT_MAX_BYTES) {
        throw new SettingsError('备份过大（>1MB），拒绝下载。', { code: 'EINVALID' });
      }
      // ⑦ 字节保真 + **有界读**：最多读 `1MiB + 1` 字节（F1：stat→read 竞态下也不会全量读入大文件）。
      let bytes: Buffer;
      try {
        bytes = fs.readFile(filePath, CONFIG_EXPORT_MAX_BYTES);
      } catch (err) {
        throw new SettingsError('备份读取失败。', { code: 'EUNAVAILABLE', cause: err });
      }
      // ⑧ 读后再复核一次（stat 与 read 之间文件可能被增长/截断）：0 字节与超限都拒绝。
      if (bytes.byteLength === 0) {
        throw new SettingsError('备份不可用（读取到 0 字节）。', { code: 'EINVALID' });
      }
      if (bytes.byteLength > CONFIG_EXPORT_MAX_BYTES) {
        throw new SettingsError('备份过大（>1MB），拒绝下载。', { code: 'EINVALID' });
      }
      return { name, bytes: Buffer.from(bytes), size: bytes.byteLength };
    },
  };
}

/** 尾部字节 → 视图（纯函数，便于推理：半行/半个 UTF-8 字符都在第一处换行处丢弃）。 */
function parseTail(
  buffer: Buffer,
  from: number,
  limit: number,
  name: LogFileName,
  sizeBytes: number,
  warnings: string[],
): LogsFileView {
  let text = buffer.toString('utf8');
  let truncated = from > 0;
  if (from > 0) {
    const newline = text.indexOf('\n');
    if (newline < 0) {
      warnings.push('尾部 64KB 内没有完整行');
      return {
        source: 'file',
        name,
        exists: true,
        sizeBytes,
        lines: [],
        limit,
        truncated,
        warnings,
      };
    }
    text = text.slice(newline + 1);
  }
  const raw = text.split(/\r?\n/);
  while (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();
  const cleaned = raw.filter((line) => line.trim() !== '').map((line) => redactLogText(line));
  // 先按行数上限取**最新**的 200 行，再按 limit 取最新若干行（两个上限同口径，都是「尾部优先」）。
  const capped = cleaned.length > LOG_FILE_TAIL_LINES
    ? cleaned.slice(cleaned.length - LOG_FILE_TAIL_LINES)
    : cleaned;
  if (capped.length < cleaned.length) truncated = true;
  const limited = capped.length > limit ? capped.slice(capped.length - limit) : capped;
  if (limited.length < capped.length) truncated = true;
  // 与缓冲视图同口径：`lines`（字符串数组）的 JSON 字节也不超过 64KB —— 从最旧丢，至少留 1 行。
  let keep = 0;
  let used = 2; // `[` `]`
  for (let index = limited.length - 1; index >= 0; index -= 1) {
    const cost = Buffer.byteLength(JSON.stringify(limited[index]), 'utf8') + (keep > 0 ? 1 : 0);
    if (keep > 0 && used + cost > LOG_VIEW_MAX_BYTES) break;
    used += cost;
    keep += 1;
  }
  const lines = keep >= limited.length ? limited : limited.slice(limited.length - keep);
  if (lines.length < limited.length) truncated = true;
  return {
    source: 'file',
    name,
    exists: true,
    sizeBytes,
    lines,
    limit,
    truncated,
    warnings,
  };
}
