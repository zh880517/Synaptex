export type CacheLogLayer = 'retrieval' | 'answer' | 'none';
export type CacheLogStatus = 'hit' | 'miss' | 'coalesced' | 'bypass' | 'stale';

/** 缓存内部日志。不得包含完整 query、缓存键正文、答案正文或 source 授权细节。 */
export interface CacheLogEntry {
  cacheLayer: CacheLogLayer;
  cacheStatus: CacheLogStatus;
  cacheKeyVersion: string;
  cacheReason: string;
  cacheAgeMs: number | null;
  coalesced: boolean;
  savedCalls: number;
}

export function serializeCacheLog(entry: CacheLogEntry): string {
  return JSON.stringify(entry);
}
