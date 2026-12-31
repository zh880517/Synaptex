import type {
  CacheEntry,
  RequestCacheOptions,
  SingleFlightEntry,
  SingleFlightResult,
} from './types.js';

export type {
  CacheEntry,
  CacheOptions,
  RequestCacheOptions,
  SingleFlightEntry,
  SingleFlightResult,
} from './types.js';

type Clock = () => number;
type Task<TValue> = () => TValue | PromiseLike<TValue>;

/**
 * 只保存进程内完成值的 TTL/LRU 缓存。
 *
 * 缓存不创建定时器，过期项在访问时惰性删除。clone 由调用方提供时，
 * 写入和读取都会复制一次，以避免缓存值和请求响应共享可变对象。
 */
export class RequestCache<TValue = unknown> {
  private readonly entries = new Map<string, CacheEntry<TValue>>();
  private readonly now: Clock;
  private readonly clone?: (value: TValue) => TValue;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private disposed = false;

  constructor(options: RequestCacheOptions<TValue>) {
    if (!Number.isSafeInteger(options.maxEntries) || options.maxEntries < 0) {
      throw new RangeError('maxEntries must be a non-negative safe integer');
    }
    if (!Number.isFinite(options.ttlMs) || options.ttlMs < 0) {
      throw new RangeError('ttlMs must be a non-negative finite number');
    }
    this.maxEntries = options.maxEntries;
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? Date.now;
    this.clone = options.clone;
  }

  /** 当前未过期项的数量。过期项只会在访问或写入时清理。 */
  get size(): number {
    this.purgeExpired();
    return this.entries.size;
  }

  /** `size` 的方法形式，供需要避免属性读取的内部调用方使用。 */
  getSize(): number {
    return this.size;
  }

  /** 读取并刷新 LRU 顺序。TTL 从最近一次写入开始计算，不因命中而延长。 */
  get(key: string): TValue | undefined {
    return this.getWithAge(key)?.value;
  }

  /** 读取值及其写入年龄，供内部可观测性使用。过期项返回 stale 标记并立即删除。 */
  getWithAge(key: string): { value?: TValue; ageMs: number; stale: boolean } | undefined {
    if (this.disposed) return undefined;
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    const accessedAt = this.now();
    if (entry.expiresAt <= accessedAt) {
      this.entries.delete(key);
      return { ageMs: Math.max(0, accessedAt - entry.createdAt), stale: true };
    }
    this.entries.delete(key);
    this.entries.set(key, { ...entry, lastAccessedAt: accessedAt });
    return {
      value: this.copy(entry.value),
      ageMs: Math.max(0, accessedAt - entry.createdAt),
      stale: false,
    };
  }

  /** 判断键是否仍然有效，不复制值，也不改变 LRU 顺序。 */
  has(key: string): boolean {
    if (this.disposed) return false;
    const entry = this.entries.get(key);
    if (entry === undefined) return false;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  /** 写入或替换项。容量超限时只淘汰最旧的 LRU 项。 */
  put(key: string, value: TValue): void {
    if (this.disposed || this.maxEntries === 0) return;
    const createdAt = this.now();
    const entry: CacheEntry<TValue> = {
      value: this.copy(value),
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      lastAccessedAt: createdAt,
    };
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** 显式删除项，并返回是否实际删除。 */
  delete(key: string): boolean {
    if (this.disposed) return false;
    return this.entries.delete(key);
  }

  /** 清空所有完成值。 */
  clear(): void {
    this.entries.clear();
  }

  /** 释放缓存实例。释放后读取为空，后续写入被忽略。 */
  dispose(): void {
    this.entries.clear();
    this.disposed = true;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private purgeExpired(): void {
    if (this.disposed || this.entries.size === 0) return;
    const current = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= current) this.entries.delete(key);
    }
  }

  private copy(value: TValue): TValue {
    return this.clone === undefined ? value : this.clone(value);
  }
}

export interface SingleFlightOptions {
  now?: Clock;
}

/**
 * 只合并同键在途任务的 single-flight 原语。
 *
 * 任务完成或失败都会移除登记。清理时比较当前 promise 身份，因此显式
 * 删除后重新登记的新任务不会被旧任务的清理回调误删。
 */
export class SingleFlight<TValue = unknown> {
  private readonly entries = new Map<string, SingleFlightEntry<TValue>>();
  private readonly now: Clock;
  private disposed = false;

  constructor(options: SingleFlightOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  getSize(): number {
    return this.entries.size;
  }

  /** 返回当前在途 promise，不会创建任务。 */
  get(key: string): Promise<TValue> | undefined {
    return this.entries.get(key)?.promise;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /**
   * 登记任务或等待已有任务。leader 的 factory 只会执行一次。
   * 也接受一个已有 promise，便于调用方在任务已先行创建时登记它。
   */
  run(key: string, factory: Task<TValue>): SingleFlightResult<TValue>;
  run(key: string, promise: PromiseLike<TValue>): SingleFlightResult<TValue>;
  run(key: string, factoryOrPromise: Task<TValue> | PromiseLike<TValue>): SingleFlightResult<TValue> {
    const existing = this.entries.get(key);
    if (existing !== undefined) return resultFor(existing.promise, false);

    const promise = this.toPromise(factoryOrPromise);
    if (this.disposed) return resultFor(promise, true);

    this.entries.set(key, { promise, startedAt: this.now() });
    this.attachCleanup(key, promise);
    return resultFor(promise, true);
  }

  /** 明确的登记别名，语义等同于 `run(key, promise)`。 */
  register(key: string, promise: PromiseLike<TValue>): SingleFlightResult<TValue> {
    return this.run(key, promise);
  }

  /** 返回任务结果，调用方不需要读取 leader/coalesced 状态时使用。 */
  execute(key: string, factory: Task<TValue>): Promise<TValue> {
    return this.run(key, factory).promise;
  }

  /** `execute` 的语义别名，供接线层表达“获取或创建”。 */
  getOrCreate(key: string, factory: Task<TValue>): Promise<TValue> {
    return this.execute(key, factory);
  }

  /** 仅在 promise 身份匹配时删除，省略身份时删除当前项。 */
  delete(key: string, expected?: Promise<TValue>): boolean {
    const current = this.entries.get(key);
    if (current === undefined || (expected !== undefined && current.promise !== expected)) return false;
    this.entries.delete(key);
    return true;
  }

  /** 清空登记，不取消底层任务。 */
  clear(): void {
    this.entries.clear();
  }

  /** 释放实例并停止后续登记。已有任务仍会自然完成。 */
  dispose(): void {
    this.entries.clear();
    this.disposed = true;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private toPromise(factoryOrPromise: Task<TValue> | PromiseLike<TValue>): Promise<TValue> {
    try {
      const result = typeof factoryOrPromise === 'function'
        ? (factoryOrPromise as Task<TValue>)()
        : factoryOrPromise;
      return Promise.resolve(result);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private attachCleanup(key: string, promise: Promise<TValue>): void {
    void promise.then(
      () => this.removeIfSame(key, promise),
      () => this.removeIfSame(key, promise),
    );
  }

  private removeIfSame(key: string, promise: Promise<TValue>): void {
    if (this.entries.get(key)?.promise === promise) this.entries.delete(key);
  }
}

function resultFor<TValue>(promise: Promise<TValue>, leader: boolean): SingleFlightResult<TValue> {
  return {
    promise,
    status: leader ? 'leader' : 'coalesced',
    leader,
    coalesced: !leader,
  };
}
