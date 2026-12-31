/** 缓存层，用于内部可观测字段，不出现在公开响应协议中。 */
export type CacheLayer = 'retrieval' | 'answer';

/** 已完成缓存读取的状态。 */
export type CacheStatus = 'hit' | 'miss' | 'coalesced' | 'bypass' | 'stale';

/** 与设计文档中的命名保持一致的别名。 */
export type CacheHitStatus = CacheStatus;

/** 单个已完成缓存项的内部元数据。 */
export interface CacheEntry<TValue> {
  value: TValue;
  createdAt: number;
  expiresAt: number;
  /** 最近一次命中或写入的时间，用于需要时实现 LRU。 */
  lastAccessedAt: number;
}

/** TTL、容量和复制策略由缓存实例显式提供。 */
export interface CacheOptions<TValue = unknown> {
  maxEntries: number;
  ttlMs: number;
  now?: () => number;
  clone?: (value: TValue) => TValue;
}

/** 语义更明确的内部别名，供 T02 复用。 */
export type RequestCacheOptions<TValue = unknown> = CacheOptions<TValue>;

/** single-flight 登记结果。leader 创建底层任务，coalesced 等待已有任务。 */
export interface SingleFlightResult<TValue> {
  promise: Promise<TValue>;
  status: 'leader' | 'coalesced';
  leader: boolean;
  coalesced: boolean;
}

/** single-flight 在途项的最小内部形状。 */
export interface SingleFlightEntry<TValue> {
  promise: Promise<TValue>;
  startedAt: number;
}
