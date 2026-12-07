/**
 * 配置文档的持久化：读取快照、备份、原子写、陈旧临时文件清扫、备份列表。
 *
 * **不 import `../config.js`**（`config.ts` → 本文件，避免运行时循环依赖）；本文件只做文件语义，
 * 不做配置校验（校验在 `validate.ts`，由 `../config.ts` 的 `parseConfig` 提供唯一入口）。
 *
 * 写序列（S2）：同目录临时文件（`wx`，0o600）→ write → fsync → close → rename 覆盖；
 * 失败只清理本事务的临时文件，绝不触碰目标文件与既有备份。Windows 上不做目录 fsync（实测 EPERM）。
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { isProcessAlive } from '../service/instance-lock.js';
import { SettingsError } from './errors.js';
import type { ConfigDocument, FileOps, TimerApi } from './types.js';

/** 备份文件只读信息（T5 备份入口展示用）。 */
export interface ConfigBackupInfo {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
}

export const CONFIG_FILE_NAME = 'config.json';
/** 临时文件前缀：`.tmp-config-<pid>-<8hex>`（pid 用于判定残留归属）。 */
export const TMP_PREFIX = '.tmp-config-';
export const BACKUP_INFIX = '.bak-';
/** 同秒备份最多探测次数；仍冲突则 EBACKUP（绝不覆盖既有备份）。 */
export const MAX_BACKUP_PROBES = 100;
/** rename 瞬时失败（Windows 上目标被编辑器/AV 持句柄 → EPERM）的重试等待。 */
export const RENAME_RETRY_DELAYS_MS: readonly number[] = [25, 50, 100];

const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const TMP_CREATE_ATTEMPTS = 5;

/** 默认文件系统实现（`node:fs` 同步子集）。 */
export const nodeFileOps: FileOps = {
  exists: (file) => existsSync(file),
  mkdirp: (dir) => {
    mkdirSync(dir, { recursive: true });
  },
  readText: (file) => readFileSync(file, 'utf8'),
  readBytes: (file) => readFileSync(file),
  stat: (file) => {
    const info = statSync(file);
    return { mtimeMs: info.mtimeMs, size: info.size };
  },
  open: (file, flags, mode) => openSync(file, flags, mode),
  write: (fd, data) => {
    writeSync(fd, data);
  },
  fsync: (fd) => {
    fsyncSync(fd);
  },
  close: (fd) => {
    closeSync(fd);
  },
  rename: (from, to) => {
    renameSync(from, to);
  },
  unlink: (file) => {
    unlinkSync(file);
  },
  readdir: (dir) => readdirSync(dir),
};

/** 默认时钟/定时器；`sleep` 用 `Atomics.wait` 同步阻塞（只在 rename 重试路径）。 */
export const systemTimers: TimerApi = {
  now: () => new Date(),
  sleep: (ms) => {
    if (!(ms > 0)) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
  setTimer: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(handle) };
  },
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** `yyyyMMddHHmmss`（UTC）：备份文件名时间戳口径。 */
export function utcStamp(at: Date): string {
  return `${at.getUTCFullYear()}${pad2(at.getUTCMonth() + 1)}${pad2(at.getUTCDate())}`
    + `${pad2(at.getUTCHours())}${pad2(at.getUTCMinutes())}${pad2(at.getUTCSeconds())}`;
}

/** 备份文件名：`<file>.bak-<UTC stamp>`；第 2 次起追加 `-2`、`-3`…（绝不覆盖）。 */
export function backupName(file: string, at: Date, attempt: number): string {
  const suffix = attempt <= 0 ? '' : `-${attempt + 1}`;
  return `${file}${BACKUP_INFIX}${utcStamp(at)}${suffix}`;
}

/** canonical 序列化：2 空格缩进 + 尾换行（与既有 `saveConfig` 逐字一致）。 */
export function serializeConfig(raw: unknown): string {
  return `${JSON.stringify(raw, null, 2)}\n`;
}

/** 文件指纹：`sha256(text)` 前 16 hex（不依赖 mtime，跨盘复制稳定）。 */
export function digestOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

function errnoOf(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 严格位于 root 之下（不含 root 本身、不允许 `..` 逃逸/异盘）。
 *
 * E9 单点：`settings/service.ts`（config.json / 备份路径）与 `settings/llm-secret-store.ts`
 * （DPAPI 密钥文件）都必须 import 这一份实现，禁止再复制路径判定逻辑。
 */
export function isStrictlyInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '') return false;
  if (path.isAbsolute(relative)) return false;
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false;
  return true;
}

function safeUnlink(ops: FileOps, file: string): void {
  try {
    ops.unlink(file);
  } catch {
    // 清理是 best-effort：目标可能已被删除/是目录。
  }
}

function safeClose(ops: FileOps, fd: number): void {
  try {
    ops.close(fd);
  } catch {
    // fd 可能已关闭。
  }
}

/** 读磁盘文档（只读、不建目录、不校验）：`raw` 非对象或 JSON 非法时给 `parseError`。 */
export function readConfigDocument(
  file: string,
  options: { fs?: FileOps } = {},
): ConfigDocument & { parseError?: string } {
  const ops = options.fs ?? nodeFileOps;
  const notFound: ConfigDocument = {
    file,
    exists: false,
    text: '',
    raw: {},
    digest: digestOf(''),
    mtimeMs: null,
    sizeBytes: 0,
  };
  if (!ops.exists(file)) return notFound;

  let text: string;
  try {
    text = ops.readText(file);
  } catch (err) {
    if (errnoOf(err) === 'ENOENT') return notFound;
    throw new SettingsError(
      `配置读取失败：无法读取 ${file}。原因：${errnoOf(err) ?? messageOf(err)}。请检查文件权限。`,
      { code: 'EINVALID', cause: err, details: { file } },
    );
  }

  let mtimeMs: number | null = null;
  try {
    mtimeMs = ops.stat(file).mtimeMs;
  } catch {
    mtimeMs = null;
  }

  let raw: Record<string, unknown> = {};
  let parseError: string | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      parseError = 'config.json 不是合法的配置对象（需为 JSON 对象）';
    } else {
      raw = parsed;
    }
  } catch (err) {
    parseError = `config.json 不是合法 JSON：${messageOf(err)}`;
  }

  const document: ConfigDocument & { parseError?: string } = {
    file,
    exists: true,
    text,
    raw,
    digest: digestOf(text),
    mtimeMs,
    sizeBytes: Buffer.byteLength(text, 'utf8'),
  };
  if (parseError !== undefined) document.parseError = parseError;
  return document;
}

function backupError(target: string, cause: unknown, reason?: string): SettingsError {
  const code = errnoOf(cause) ?? (cause instanceof Error ? cause.message : 'EUNKNOWN');
  const detail = reason === undefined ? code : `${reason}（${code}）`;
  return new SettingsError(
    `配置保存失败：无法创建配置备份（${target}）。原因：${detail}。请检查数据目录写权限或磁盘空间后重试；配置未改动。`,
    { code: 'EBACKUP', cause, details: { path: target }, backupPath: target },
  );
}

/**
 * 备份写前**原始字节**；返回备份绝对路径。
 * 调用方必须保证目标文件存在（不存在时无可备份对象，不产生备份）。
 * 同秒冲突追加 `-2`…`-100`；创建后逐字节读回校验，不一致删除本次备份并 EBACKUP。
 */
export function backupConfigFile(
  file: string,
  text: string,
  options: { fs?: FileOps; now?: () => Date } = {},
): string {
  const ops = options.fs ?? nodeFileOps;
  const at = (options.now ?? (() => new Date()))();
  const expected = Buffer.from(text, 'utf8');

  for (let attempt = 0; attempt < MAX_BACKUP_PROBES; attempt += 1) {
    const target = backupName(file, at, attempt);
    let fd = -1;
    try {
      fd = ops.open(target, 'wx', 0o600);
    } catch (err) {
      if (errnoOf(err) === 'EEXIST') continue;
      throw backupError(target, err);
    }
    try {
      ops.write(fd, text);
      ops.fsync(fd);
      ops.close(fd);
      fd = -1;
    } catch (err) {
      if (fd >= 0) safeClose(ops, fd);
      safeUnlink(ops, target);
      throw backupError(target, err);
    }
    let written: Buffer;
    try {
      written = Buffer.from(ops.readBytes(target));
    } catch (err) {
      safeUnlink(ops, target);
      throw backupError(target, err, '备份读回失败');
    }
    if (Buffer.compare(written, expected) !== 0) {
      safeUnlink(ops, target);
      throw backupError(target, undefined, '备份读回校验不一致');
    }
    return target;
  }
  throw backupError(
    backupName(file, at, 0),
    undefined,
    `同秒备份冲突超过 ${MAX_BACKUP_PROBES} 次`,
  );
}

function tempName(file: string): string {
  return path.join(path.dirname(file), `${TMP_PREFIX}${process.pid}-${randomBytes(4).toString('hex')}`);
}

function writeError(file: string, cause: unknown, retries: number): SettingsError {
  const code = errnoOf(cause) ?? (cause instanceof Error ? cause.message : 'EUNKNOWN');
  return new SettingsError(
    `配置保存失败：无法原子写入 ${path.basename(file)}。原因：${code}（已重试 ${retries} 次）。`
      + '请检查数据目录写权限、磁盘空间，或关闭占用该文件的程序后重试。',
    { code: 'EWRITE', cause, details: { file, retries } },
  );
}

/**
 * 原子写：同目录临时文件 + fsync + rename 覆盖。
 *
 * - 目标文件只会是「旧内容」或「新内容」，绝不出现半截；
 * - 失败清理本事务 tmp，**不触碰**目标文件与任何备份；
 * - rename 对 EPERM/EBUSY/EACCES 按 `retryDelaysMs` 重试（Windows 上目标被占用时给 EPERM）；
 * - 非 Windows 额外 fsync 目录（best-effort；Windows 上 fsync 目录 = EPERM，必须跳过）。
 */
export function writeConfigAtomic(
  file: string,
  text: string,
  options: { fs?: FileOps; timers?: TimerApi; retryDelaysMs?: readonly number[] } = {},
): void {
  const ops = options.fs ?? nodeFileOps;
  const timers = options.timers ?? systemTimers;
  const delays = options.retryDelaysMs ?? RENAME_RETRY_DELAYS_MS;
  const dir = path.dirname(file);

  try {
    ops.mkdirp(dir);
  } catch (err) {
    throw writeError(file, err, 0);
  }

  let tmp = '';
  let fd = -1;
  try {
    for (let attempt = 0; attempt < TMP_CREATE_ATTEMPTS; attempt += 1) {
      const candidate = tempName(file);
      try {
        fd = ops.open(candidate, 'wx', 0o600);
        tmp = candidate;
        break;
      } catch (err) {
        if (errnoOf(err) === 'EEXIST' && attempt + 1 < TMP_CREATE_ATTEMPTS) continue;
        throw err;
      }
    }
    if (fd < 0) throw new Error('无法创建临时文件');
    ops.write(fd, text);
    ops.fsync(fd);
    ops.close(fd);
    fd = -1;
  } catch (err) {
    if (fd >= 0) safeClose(ops, fd);
    if (tmp !== '') safeUnlink(ops, tmp);
    throw writeError(file, err, 0);
  }

  let retries = 0;
  for (;;) {
    try {
      ops.rename(tmp, file);
      break;
    } catch (err) {
      const code = errnoOf(err);
      if (code !== undefined && RENAME_RETRY_CODES.has(code) && retries < delays.length) {
        const wait = delays[retries] ?? 0;
        retries += 1;
        try {
          timers.sleep(wait);
        } catch {
          // 注入的 sleep 失败不影响重试语义。
        }
        continue;
      }
      safeUnlink(ops, tmp);
      throw writeError(file, err, retries);
    }
  }

  // 目录 fsync：POSIX 上确保 rename 落盘；Windows 上 EPERM（本机实测），跳过。
  if (process.platform !== 'win32') {
    try {
      const dirFd = ops.open(dir, 'r');
      try {
        ops.fsync(dirFd);
      } finally {
        ops.close(dirFd);
      }
    } catch {
      // best-effort：失败不影响「已成功原子替换」的结论。
    }
  }
}

/** 从 `.tmp-config-<pid>-<hex>` 解析 pid；不匹配返回 undefined。 */
export function parseTempPid(name: string): number | undefined {
  if (!name.startsWith(TMP_PREFIX)) return undefined;
  const parts = name.slice(TMP_PREFIX.length).split('-');
  const pidText = parts[0];
  if (pidText === undefined || !/^\d+$/.test(pidText)) return undefined;
  const pid = Number.parseInt(pidText, 10);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * 清扫本目录内「本工具产生且归属进程已死」的残留临时文件；返回被删路径。
 * 只认 `.tmp-config-` 前缀 + 可解析 pid；`config.json`/`*.bak-*`/子目录/其它文件一律不碰。
 */
export function sweepStaleTempFiles(
  file: string,
  options: { fs?: FileOps; isAlive?: (pid: number) => boolean } = {},
): string[] {
  const ops = options.fs ?? nodeFileOps;
  const alive = options.isAlive ?? isProcessAlive;
  const dir = path.dirname(file);
  let names: string[];
  try {
    names = ops.readdir(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const pid = parseTempPid(name);
    if (pid === undefined) continue;
    if (alive(pid)) continue;
    const target = path.join(dir, name);
    if (path.dirname(path.resolve(target)) !== path.resolve(dir)) continue;
    try {
      ops.unlink(target);
      removed.push(target);
    } catch {
      // 可能已被其它实例清理，或是同名目录：忽略。
    }
  }
  return removed;
}

/** 备份列表（只读）：识别 `<basename>.bak-*`，按 mtime 升序；不清理。 */
export function listConfigBackups(
  file: string,
  options: { fs?: FileOps } = {},
): ConfigBackupInfo[] {
  const ops = options.fs ?? nodeFileOps;
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}${BACKUP_INFIX}`;
  let names: string[];
  try {
    names = ops.readdir(dir);
  } catch {
    return [];
  }
  const backups: ConfigBackupInfo[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(dir, name);
    try {
      const info = ops.stat(full);
      backups.push({ path: full, name, size: info.size, mtimeMs: info.mtimeMs });
    } catch {
      // 列目录后被删除：忽略。
    }
  }
  backups.sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
  return backups;
}
