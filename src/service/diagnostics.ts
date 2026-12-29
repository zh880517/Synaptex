/**
 * 只读诊断门面：提供进程内日志缓冲、配置导出和配置备份下载。
 * 诊断接口只读磁盘，不创建、删除或修改任何文件。
 */
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { isStrictlyInside, serializeConfig } from '../settings/config-store.js';
import type { ConfigBackupInfo } from '../settings/config-store.js';
import { isSensitivePath, redactUrlUserinfo } from '../settings/diff.js';
import { SettingsError } from '../settings/errors.js';
import type { LogBuffer, LogEntry } from './log-buffer.js';

export const CONFIG_EXPORT_MAX_BYTES = 1024 * 1024;
export const BACKUPS_VIEW_MAX = 200;

export interface ConfigExportView {
  readonly name: 'config.json';
  readonly text: string;
  readonly byteLength: number;
}

export interface ExportSnapshot {
  readonly exists: boolean;
  readonly invalid: readonly { readonly path: string; readonly message: string }[];
  readonly raw?: unknown;
}

export interface BackupViewItem {
  readonly name: string;
  readonly createdAt: string;
  readonly size: number;
}

export interface BackupFileView {
  readonly name: string;
  readonly bytes: Buffer;
  readonly size: number;
}

/** 可注入的只读文件操作。额外方法允许旧测试替身平滑迁移。 */
export interface DiagnosticsFs {
  lstat(file: string): { isFile: boolean; isDirectory: boolean; isSymbolicLink: boolean; size: number } | undefined;
  readFile(file: string, maxBytes?: number): Buffer;
  statFile(file: string): { mtimeMs: number; size: number };
}

export interface LogsBufferView {
  readonly source: 'buffer';
  readonly lines: LogEntry[];
  readonly limit: number;
  readonly total: number;
  readonly dropped: number;
  readonly truncated: boolean;
  readonly warnings: string[];
}

export interface DiagnosticsDeps {
  dataDir: string;
  buffer: LogBuffer;
  fs?: DiagnosticsFs;
}

export interface Diagnostics {
  logs(options?: { limit?: unknown }): LogsBufferView;
  exportConfig(snapshot: ExportSnapshot): ConfigExportView;
  backups(list: readonly ConfigBackupInfo[]): BackupViewItem[];
  backupFile(input: { name: unknown; list: readonly ConfigBackupInfo[] }): BackupFileView;
}

const nodeDiagnosticsFs: DiagnosticsFs = {
  lstat(file: string) {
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
  readFile(file: string, maxBytes?: number): Buffer {
    if (maxBytes === undefined) return readFileSync(file);
    const fd = openSync(file, 'r');
    try {
      const stats = fstatSync(fd);
      const size = Math.min(Math.max(0, stats.size), Math.max(0, Math.trunc(maxBytes)) + 1);
      const buffer = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const read = readSync(fd, buffer, offset, size - offset, offset);
        if (read <= 0) break;
        offset += read;
      }
      return offset === size ? buffer : buffer.subarray(0, offset);
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  },
  statFile(file: string) {
    const stats = statSync(file);
    return { mtimeMs: stats.mtimeMs, size: stats.size };
  },
};

function safeCall<T>(work: () => T): T | undefined {
  try { return work(); } catch { return undefined; }
}

function deepRedact(raw: unknown, prefix = '', depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (raw === null || typeof raw !== 'object') {
    return typeof raw === 'string' ? redactUrlUserinfo(raw) : raw;
  }
  if (depth > 64) {
    throw new SettingsError('配置层级过深（>64 层），拒绝导出。', { code: 'EINVALID' });
  }
  const container = raw as object;
  if (seen.has(container)) {
    throw new SettingsError('配置存在循环引用，拒绝导出。', { code: 'EINVALID' });
  }
  seen.add(container);
  if (Array.isArray(raw)) return raw.map((item, index) => deepRedact(item, `${prefix}[${index}]`, depth + 1, seen));
  const source = raw as Record<string, unknown>;
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    const childPath = prefix === '' ? key : `${prefix}.${key}`;
    out[key] = isSensitivePath(childPath) ? '***' : deepRedact(source[key], childPath, depth + 1, seen);
  }
  return out;
}

const BACKUP_STAMP = /\.bak-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:-\d+)?$/;
function createdAtOf(item: ConfigBackupInfo): string {
  const match = BACKUP_STAMP.exec(item.name);
  if (match !== null) {
    const values = match.slice(1).map(Number);
    const year = values[0] as number;
    const month = values[1] as number;
    const day = values[2] as number;
    const hour = values[3] as number;
    const minute = values[4] as number;
    const second = values[5] as number;
    const at = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    if (Number.isFinite(at.getTime()) && at.getUTCFullYear() === year && at.getUTCMonth() + 1 === month
      && at.getUTCDate() === day && at.getUTCHours() === hour && at.getUTCMinutes() === minute
      && at.getUTCSeconds() === second) return at.toISOString();
  }
  return new Date(Math.trunc(item.mtimeMs)).toISOString();
}

function isSafeBackupName(name: unknown): name is string {
  if (typeof name !== 'string' || name === '' || path.basename(name) !== name) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return false;
  return /^[\x20-\x7e]+$/.test(name) && !name.includes('"');
}

export function createDiagnostics(deps: DiagnosticsDeps): Diagnostics {
  const dataDir = path.resolve(deps.dataDir);
  const fs = deps.fs ?? nodeDiagnosticsFs;
  return {
    logs(options: { limit?: unknown } = {}): LogsBufferView {
      const snapshot = deps.buffer.snapshot(options.limit);
      return {
        source: 'buffer',
        lines: snapshot.lines,
        limit: snapshot.limit,
        total: snapshot.total,
        dropped: snapshot.dropped,
        truncated: snapshot.truncated,
        warnings: [],
      };
    },
    exportConfig(snapshot: ExportSnapshot): ConfigExportView {
      if (snapshot.exists !== true) {
        throw new SettingsError('配置文件不存在（config.json 未创建），无法导出。', { code: 'EUNAVAILABLE' });
      }
      if (Array.isArray(snapshot.invalid) && snapshot.invalid.some((field) => field?.path === '')) {
        throw new SettingsError('配置文件不是合法 JSON 对象，无法导出。', { code: 'EUNAVAILABLE' });
      }
      if (snapshot.raw === undefined) {
        throw new SettingsError('配置快照缺少原始内容，无法导出。', { code: 'EUNAVAILABLE' });
      }
      let text: string;
      try {
        text = serializeConfig(deepRedact(snapshot.raw));
      } catch (err) {
        if (err instanceof SettingsError) throw err;
        throw new SettingsError('配置内容无法序列化导出（结构异常）。', { code: 'EINVALID', cause: err });
      }
      const byteLength = Buffer.byteLength(text, 'utf8');
      if (byteLength > CONFIG_EXPORT_MAX_BYTES) {
        throw new SettingsError('配置文件过大（>1MB），拒绝在线导出。', { code: 'EINVALID' });
      }
      return { name: 'config.json', text, byteLength };
    },
    backups(list: readonly ConfigBackupInfo[]): BackupViewItem[] {
      const view = (Array.isArray(list) ? list : [])
        .filter((item) => item !== null && typeof item === 'object' && isSafeBackupName(item.name))
        .map((item) => ({ name: item.name, createdAt: createdAtOf(item), size: item.size }));
      view.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.name.localeCompare(left.name));
      return view.slice(0, BACKUPS_VIEW_MAX);
    },
    backupFile(input: { name: unknown; list: readonly ConfigBackupInfo[] }): BackupFileView {
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (name === '') throw new SettingsError('备份名不合法：name 不能为空。', {
        code: 'EINVALID', fields: [{ path: 'name', message: 'name 不能为空' }],
      });
      if (!isSafeBackupName(name)) throw new SettingsError('备份名不合法：只接受可打印 ASCII 且不含双引号的备份名。', {
        code: 'EINVALID', fields: [{ path: 'name', message: 'name 含不允许的字符' }],
      });
      const items = Array.isArray(input.list) ? input.list : [];
      if (!items.some((item) => item !== null && typeof item === 'object' && item.name === name)) {
        throw new SettingsError('备份名不合法或不存在。', { code: 'EINVALID', fields: [{ path: 'name', message: '名单里没有该备份' }] });
      }
      const filePath = path.join(dataDir, name);
      if (!isStrictlyInside(dataDir, filePath)) {
        throw new SettingsError('备份名不合法：路径越界。', { code: 'EINVALID', fields: [{ path: 'name', message: 'name 越界' }] });
      }
      const meta = safeCall(() => fs.lstat(filePath));
      if (meta === undefined || meta.isFile !== true || meta.size <= 0) {
        throw new SettingsError('备份不可用（不是普通文件或为空）。', { code: 'EINVALID', fields: [{ path: 'name', message: '备份不可用' }] });
      }
      const fresh = safeCall(() => fs.statFile(filePath));
      const size = fresh === undefined ? meta.size : fresh.size;
      if (size > CONFIG_EXPORT_MAX_BYTES) throw new SettingsError('备份过大（>1MB），拒绝下载。', { code: 'EINVALID' });
      let bytes: Buffer;
      try { bytes = fs.readFile(filePath, CONFIG_EXPORT_MAX_BYTES); }
      catch (err) { throw new SettingsError('备份读取失败。', { code: 'EUNAVAILABLE', cause: err }); }
      if (bytes.byteLength === 0) throw new SettingsError('备份不可用（读取到 0 字节）。', { code: 'EINVALID' });
      if (bytes.byteLength > CONFIG_EXPORT_MAX_BYTES) throw new SettingsError('备份过大（>1MB），拒绝下载。', { code: 'EINVALID' });
      return { name, bytes: Buffer.from(bytes), size: bytes.byteLength };
    },
  };
}
