/**
 * Settings 测试用注入件（非 `.test.ts`，不会被 `node --test dist/tests` 当作用例）。
 *
 * - `faultyFs`：包装默认 `nodeFileOps`，按「第 N 次 / 前 N 次 / 路径匹配」注入 errno，
 *   用于模拟 Windows rename EPERM、写盘 ENOSPC、fsync EIO、读回被截断等真实失败；
 *   这样失败注入不依赖「只读目录」（Windows 上 chmod 目录仍可写，实测）。
 * - `fakeTimers`：确定性时钟 + 手动触发的定时器，避免真等 build/drain 超时。
 */
import { nodeFileOps } from '../../src/settings/config-store.js';
import type { FileOps, TimerApi } from '../../src/settings/types.js';

export interface FaultRule {
  /** 注入的 errno；缺省 `EIO`。 */
  errno?: string;
  /** 只让**前** N 次调用失败。 */
  times?: number;
  /** 只让**第** N 次调用（1 起）失败。 */
  at?: number;
  /** 额外条件：调用首个字符串参数（通常是路径）需满足。 */
  when?: (arg: string) => boolean;
  message?: string;
}

export type FsFaultKey =
  | 'exists'
  | 'mkdirp'
  | 'readText'
  | 'readBytes'
  | 'stat'
  | 'open'
  | 'write'
  | 'fsync'
  | 'close'
  | 'rename'
  | 'unlink'
  | 'readdir';

export interface FaultyFs extends FileOps {
  /** 每个操作被调用的次数。 */
  calls: Record<string, number>;
  callCount(name: FsFaultKey): number;
}

function makeError(rule: FaultRule): NodeJS.ErrnoException {
  const errno = rule.errno ?? 'EIO';
  const err = new Error(rule.message ?? `${errno}: 注入的文件系统失败`) as NodeJS.ErrnoException;
  err.code = errno;
  return err;
}

/** 包装 FileOps，按规则注入失败并统计调用次数。 */
export function faultyFs(
  faults: Partial<Record<FsFaultKey, FaultRule>>,
  base: FileOps = nodeFileOps,
): FaultyFs {
  const calls: Record<string, number> = {};
  const seen: Record<string, number> = {};

  const record = (name: string): void => {
    calls[name] = (calls[name] ?? 0) + 1;
  };
  const faultFor = (name: FsFaultKey, firstArg: string | undefined): FaultRule | undefined => {
    const rule = faults[name];
    if (rule === undefined) return undefined;
    const index = (seen[name] ?? 0) + 1;
    seen[name] = index;
    if (rule.when !== undefined && (firstArg === undefined || !rule.when(firstArg))) return undefined;
    if (rule.at !== undefined && index !== rule.at) return undefined;
    if (rule.times !== undefined && index > rule.times) return undefined;
    return rule;
  };
  const guard = (name: FsFaultKey, firstArg?: string): void => {
    const rule = faultFor(name, firstArg);
    if (rule !== undefined) throw makeError(rule);
  };

  return {
    calls,
    callCount: (name) => calls[name] ?? 0,
    exists(file) {
      record('exists');
      guard('exists', file);
      return base.exists(file);
    },
    mkdirp(dir) {
      record('mkdirp');
      guard('mkdirp', dir);
      base.mkdirp(dir);
    },
    readText(file) {
      record('readText');
      guard('readText', file);
      return base.readText(file);
    },
    readBytes(file) {
      record('readBytes');
      guard('readBytes', file);
      return base.readBytes(file);
    },
    stat(file) {
      record('stat');
      guard('stat', file);
      return base.stat(file);
    },
    open(file, flags, mode) {
      record('open');
      guard('open', file);
      return base.open(file, flags, mode);
    },
    write(fd, data) {
      record('write');
      guard('write');
      base.write(fd, data);
    },
    fsync(fd) {
      record('fsync');
      guard('fsync');
      base.fsync(fd);
    },
    close(fd) {
      record('close');
      guard('close');
      base.close(fd);
    },
    rename(from, to) {
      record('rename');
      guard('rename', from);
      base.rename(from, to);
    },
    unlink(file) {
      record('unlink');
      guard('unlink', file);
      base.unlink(file);
    },
    readdir(dir) {
      record('readdir');
      guard('readdir', dir);
      return base.readdir(dir);
    },
  };
}

export interface FakeTimersApi extends TimerApi {
  readonly sleeps: readonly number[];
  pending(): number;
  /** 触发当前所有未取消的定时器（模拟超时）。 */
  fire(): void;
  advance(ms: number): void;
}

/** 确定性时钟：`now` 以注入时间为起点，`sleep` 立即返回并把时间往前推。 */
export function fakeTimers(initial: Date = new Date('2026-12-07T17:21:00Z')): FakeTimersApi {
  let current = new Date(initial.getTime());
  const sleeps: number[] = [];
  const timers: { fn: () => void; cancelled: boolean }[] = [];
  return {
    sleeps,
    now: () => new Date(current.getTime()),
    sleep: (ms) => {
      sleeps.push(ms);
      current = new Date(current.getTime() + ms);
    },
    setTimer: (fn) => {
      const entry = { fn, cancelled: false };
      timers.push(entry);
      return {
        cancel: () => {
          entry.cancelled = true;
        },
      };
    },
    pending: () => timers.filter((entry) => !entry.cancelled).length,
    fire: () => {
      const due = timers.filter((entry) => !entry.cancelled);
      for (const entry of due) {
        entry.cancelled = true;
        entry.fn();
      }
    },
    advance: (ms) => {
      current = new Date(current.getTime() + ms);
    },
  };
}

/** 让出一轮事件循环（等待 promise/timer 注册完成）。 */
export function tick(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}
