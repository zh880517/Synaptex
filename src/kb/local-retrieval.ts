import type { KbDoc, KbSection, KbSource, SearchResponse, SectionStore } from '../types.js';

/** 只在构造 Gateway 时注入。两个开关独立，localOnly 是无远端调用的实验对照。 */
export interface LocalRetrievalOptions {
  fallback?: boolean;
  hybrid?: boolean;
  localOnly?: boolean;
  maxAgeMs?: number;
}

type LocalStatus = NonNullable<SearchResponse['localRetrieval']>[number];

export interface SourceOutcome {
  source: KbSource;
  docs: KbDoc[];
  error?: string;
  httpStatus?: number;
  local?: LocalStatus;
  mode?: 'hybrid' | 'fulltext';
  sectionScore?: (uri: string, section: KbSection) => number | { fused: number } | null;
}

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RRF_K = 60;

function rankWeight(rank: number | undefined): number {
  return rank === undefined ? 0 : (RRF_K + 1) / (RRF_K + rank);
}

/**
 * 每个已选源单独召回。文档在送入精排前去重，远端文档名次由其章节继承，
 * 本地只给确切版本的命中章节计分。两路原始分数不在同一尺度上。
 */
export function recallLocal(
  result: SourceOutcome, options: LocalRetrievalOptions, store: SectionStore | undefined,
  query: string, limit: number,
): SourceOutcome {
  const { source, docs, error, httpStatus } = result;
  // 正常空结果及明确的拒绝/不存在不从旧索引补齐。仅超时、限流和服务端错误可回退。
  if (httpStatus !== undefined && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429) return result;
  const mode = options.localOnly ? 'localOnly'
    : error !== undefined ? options.fallback && 'fallback'
    : options.hybrid && docs.length > 0 && 'hybrid';
  if (!mode) return result;
  const unavailable = () => mode === 'localOnly'
    ? { ...result, error: 'local FTS5 unavailable' }
    : result;

  let matches;
  try {
    if (!store?.searchLocal) return unavailable();
    matches = store.searchLocal(source.id, source.origin ?? '', query, limit, options.maxAgeMs ?? MAX_AGE_MS);
  } catch {
    // FTS5 缺失或派生缓存不可读时，健康的远端结果和原始故障语义均不变。
    return unavailable();
  }
  if (!matches.length) return result;

  const remote = new Map<string, number>();
  const merged = new Map<string, KbDoc>();
  docs.forEach((doc, index) => {
    if (!merged.has(doc.uri)) {
      remote.set(doc.uri, index + 1);
      merged.set(doc.uri, doc);
    }
  });
  const local = new Map<string, number>();
  const key = (uri: string, id: string) => JSON.stringify([uri, id]);
  let oldestFetchedAt = Infinity;
  let newestFetchedAt = 0;
  matches.forEach(({ uri, sectionId, fetchedAt }, index) => {
    const id = key(uri, sectionId);
    if (!local.has(id)) local.set(id, index + 1);
    if (!merged.has(uri)) merged.set(uri, { uri, score: 0 });
    oldestFetchedAt = Math.min(oldestFetchedAt, fetchedAt);
    newestFetchedAt = Math.max(newestFetchedAt, fetchedAt);
  });
  return {
    ...result,
    docs: [...merged.values()],
    local: { sourceId: source.id, mode, sections: local.size, oldestFetchedAt, newestFetchedAt },
    sectionScore(uri, section) {
      const fromRemote = rankWeight(remote.get(uri));
      const fromLocal = section.sectionId ? rankWeight(local.get(key(uri, section.sectionId))) : 0;
      if (!fromRemote && !fromLocal) return null;
      return (fromRemote + fromLocal) / (mode === 'hybrid' ? 2 : 1);
    },
  };
}
