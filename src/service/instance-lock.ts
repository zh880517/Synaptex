/**
 * 单实例锁：`<dataDir>/synaptex.lock`（JSON 单行）。
 *
 * 语义：
 * - `openSync(file, 'wx')` 原子创建 = 抢到锁；`EEXIST` 时按内容判定；
 * - 内容可解析且 pid 存活（或就是本进程）→ 抛 `ServiceAlreadyRunningError`（不换端口、不删别人的锁）；
 * - pid 已死 / 内容损坏 → 100ms 后重读一次，仍判定陈旧才回收，再重试创建；
 * - `release()` 幂等；只删「内容里 pid === 本进程」的锁，绝不误删其它实例的锁。
 *
 * 只写 `<dataDir>`（由调用方保证；生产 = 用户数据目录，测试 = `.tmp/tests/**`）。
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { formatServiceUrl } from './endpoint.js';
import { ServiceAlreadyRunningError, ServiceStartError } from './errors.js';

export const LOCK_FILE_NAME = 'synaptex.lock';

/** 陈旧锁二次确认等待（ms）：避免把「另一个实例刚创建、尚未写完内容」误判为残留。 */
const STALE_RECHECK_DELAY_MS = 100;

export interface InstanceLockEndpoint {
  host: string;
  port: number;
  url: string;
}

export interface InstanceLock {
  /** 锁文件绝对路径；`lockFile: null`（关闭单实例）时为空串。 */
  readonly file: string;
  /** 刷新锁内容里的监听端点（listen 拿到实际端口后调用）。 */
  update(endpoint: InstanceLockEndpoint): Promise<void>;
  /** 幂等；只删自己的锁。 */
  release(): Promise<void>;
}

export interface InstanceLockOptions {
  /** `<dataDir>`；锁文件缺省 `<dir>/synaptex.lock`。 */
  dir: string;
  host: string;
  port: number;
  /** null = 关闭单实例（仅测试/宿主自管）。 */
  lockFile?: string | null;
  info?: (message: string) => void;
  error?: (message: string) => void;
}

interface LockPayload extends InstanceLockEndpoint {
  pid: number;
  startedAt: string;
  ready?: boolean;
}

interface LockSnapshot {
  exists: boolean;
  pid: number | undefined;
  payload: LockPayload | undefined;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** pid 是否存活：EPERM 视为活着（进程存在但无权发信号），其余错误视为已退出。 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLock(file: string): LockSnapshot {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, pid: undefined, payload: undefined };
    }
    // 读不了（权限等）按「存在但不可解析」处理：后续回收失败会给出可见错误。
    return { exists: true, pid: undefined, payload: undefined };
  }
  try {
    const parsed = JSON.parse(text) as Partial<LockPayload>;
    const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
      ? parsed.pid
      : undefined;
    if (pid === undefined) return { exists: true, pid: undefined, payload: undefined };
    return {
      exists: true,
      pid,
      payload: {
        pid,
        host: typeof parsed.host === 'string' ? parsed.host : '',
        port: typeof parsed.port === 'number' ? parsed.port : 0,
        url: typeof parsed.url === 'string' ? parsed.url : '',
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
        ready: parsed.ready === true,
      },
    };
  } catch {
    return { exists: true, pid: undefined, payload: undefined };
  }
}

/** 仅信任 listen 成功后写入的实际回环地址。抢锁时的预定端口可能被其他程序占用。 */
export function localService(dir: string): { url?: string } | undefined {
  const { payload } = readLock(path.join(dir, LOCK_FILE_NAME));
  if (!payload || !isProcessAlive(payload.pid)) return undefined;
  if (!payload.ready) return {};
  const { host, port } = payload;
  if ((host !== '127.0.0.1' && host !== '::1') || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('本机服务地址无效。');
  }
  return { url: formatServiceUrl(host, port) };
}

function lockWriteError(file: string, cause: unknown): ServiceStartError {
  return new ServiceStartError(
    `服务启动失败：无法创建单实例锁（${file}）。原因：${messageOf(cause)}。请检查该目录的写权限或用 SYNAPTEX_HOME 指定可写目录。`,
    { code: 'ELOCK', cause },
  );
}

/** 原子创建 + 写入内容；已存在返回 false，其它失败抛 ELOCK。 */
function tryCreate(file: string, payload: LockPayload): boolean {
  let fd: number;
  try {
    fd = openSync(file, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw lockWriteError(file, err);
  }
  try {
    writeFileSync(fd, `${JSON.stringify(payload)}\n`, 'utf8');
  } catch (err) {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(file); } catch { /* ignore */ }
    throw lockWriteError(file, err);
  }
  try { closeSync(fd); } catch { /* ignore */ }
  return true;
}

/** 该 pid 是否构成「已在运行」：本进程重复启动，或另一存活进程。 */
function blockingPid(pid: number | undefined): number | undefined {
  if (pid === undefined) return undefined;
  if (pid === process.pid) return pid;
  return isProcessAlive(pid) ? pid : undefined;
}

function alreadyRunning(
  file: string,
  options: InstanceLockOptions,
  pid: number,
  payload: LockPayload | undefined,
): ServiceAlreadyRunningError {
  const host = payload?.host || options.host;
  const port = payload?.port || options.port;
  const url = payload?.url || formatServiceUrl(host, port);
  return new ServiceAlreadyRunningError(
    `服务启动失败：Synaptex 已在运行（pid=${pid}，${url}）。原因：锁文件 ${file} 由活动进程持有。请先退出该实例（托盘退出或结束该进程）后再启动。`,
    { pid, lockFile: file },
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createLock(file: string, options: InstanceLockOptions): InstanceLock {
  let released = false;
  return {
    file,
    async update(endpoint: InstanceLockEndpoint): Promise<void> {
      if (released) return;
      const payload: LockPayload = { pid: process.pid, ...endpoint, ready: true, startedAt: new Date().toISOString() };
      try {
        writeFileSync(file, `${JSON.stringify(payload)}\n`, 'utf8');
      } catch (err) {
        options.error?.(`更新单实例锁失败（${file}）: ${messageOf(err)}`);
      }
    },
    async release(): Promise<void> {
      if (released) return;
      released = true;
      const snapshot = readLock(file);
      if (!snapshot.exists) return;
      // 只删自己的锁：内容 pid 不是本进程时保留（可能是新实例刚抢到的锁）。
      if (snapshot.pid !== process.pid) return;
      try {
        unlinkSync(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          options.error?.(`删除单实例锁失败（${file}）: ${messageOf(err)}`);
        }
      }
    },
  };
}

function createDisabledLock(): InstanceLock {
  return {
    file: '',
    async update(): Promise<void> { /* 关闭单实例时不写锁 */ },
    async release(): Promise<void> { /* no-op */ },
  };
}

export async function acquireInstanceLock(options: InstanceLockOptions): Promise<InstanceLock> {
  const requested = options.lockFile === undefined
    ? path.join(options.dir, LOCK_FILE_NAME)
    : options.lockFile;
  if (requested === null) return createDisabledLock();
  const file = path.resolve(requested);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
  } catch (err) {
    throw lockWriteError(file, err);
  }

  const payload: LockPayload = {
    pid: process.pid,
    host: options.host,
    port: options.port,
    url: formatServiceUrl(options.host, options.port),
    startedAt: new Date().toISOString(),
  };

  if (tryCreate(file, payload)) return createLock(file, options);

  let snapshot = readLock(file);
  const active = blockingPid(snapshot.pid);
  if (active !== undefined) throw alreadyRunning(file, options, active, snapshot.payload);

  // 疑似陈旧：等一个短窗口再确认（另一个实例可能刚创建锁、还没写完内容）。
  await delay(STALE_RECHECK_DELAY_MS);
  snapshot = readLock(file);
  const recheckActive = blockingPid(snapshot.pid);
  if (recheckActive !== undefined) throw alreadyRunning(file, options, recheckActive, snapshot.payload);

  if (snapshot.exists) {
    try {
      unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw lockWriteError(file, err);
    }
    options.info?.(`发现残留锁文件（pid=${snapshot.pid ?? '未知'} 已退出），已回收`);
  }

  if (tryCreate(file, payload)) return createLock(file, options);

  // 回收后仍被抢：如实报「已在运行」，不静默换端口。
  const raced = readLock(file);
  throw alreadyRunning(file, options, raced.pid ?? process.pid, raced.payload);
}
