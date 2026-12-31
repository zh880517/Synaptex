import { lookup, pointer, scopedSections } from './kb/pointer.js';
import { distillAnswer, type AnswerSection } from './answer/distill.js';
import { parseSections, rankSections } from './kb/section.js';
import { recallLocal, type LocalRetrievalOptions, type SourceOutcome } from './kb/local-retrieval.js';
import { OpenVikingHttpError } from './kb/openviking.js';
import { MarkdownClient } from './kb/markdown.js';
import { localQuery } from './kb/embedded-retrieval.js';
import { buildRetrievalCacheKey } from './cache/key.js';
import { retrievalCacheKeyVersion } from './cache/version.js';
import { serializeCacheLog, type CacheLogEntry } from './cache/log.js';
import { RequestCache, SingleFlight } from './cache/request-cache.js';
import { drainWithTimeout } from './settings/drain.js';
import type {
  GatewayConfig,
  GatewayRunner,
  KbClient,
  KbDoc,
  KbSource,
  SearchContext,
  SearchHit,
  SearchResponse,
  SectionStore,
  SourceScope,
} from './types.js';

/**
 * M0 检索网关：OpenViking 取候选 → KB section 级重排 → 输出章节指针。
 *
 * 有持久化索引时：find 只取候选（read_content=false），section 从索引读取；
 * 没有索引时：find 直接带 content，按产品口径在线切 section。
 *
 * M1.2：支持多 source 并行 fanout。每个 source 有独立 client/project/scope：
 * - 只按 context（project/scopes）选可见 source，`enabled===false` 一律不调用；
 * - 单 source（旧 client 构造或过滤后只剩一个）输出与 M1.1 逐字一致；
 * - 多 source 才在 SearchHit 上带 source/project/scope，global 源按 globalWeight 降权、
 *   按 globalQuota 限额，uri 跨 source 去重时 project 优先。
 */

export interface GatewayOptions {
  /** 旧单 client 构造；与 sources 二选一（保留是为向后兼容）。 */
  client?: KbClient;
  /** 多 source 构造；与 client 二选一。 */
  sources?: KbSource[];
  /** 缺省项目：context.project 未给时使用。 */
  defaultProject?: string;
  config: GatewayConfig;
  sections?: SectionStore;
  /** 实验入口，默认不创建、不查询本地全文索引。 */
  localRetrieval?: LocalRetrievalOptions;
  /** 同一工作区的多个 Markdown 目录在单个索引中统一排名。 */
  poolWorkspaceSources?: boolean;
  documentRevision?: AbortSignal;
  /** 发布型知识库只返回回答模型生成的结果，禁用章节回退。 */
  requireDsh?: boolean;
  /** 裸 Gateway 的内部检索缓存选项，不映射到公开配置或响应。 */
  retrievalCache?: GatewayRetrievalCacheOptions | false;
  /** `retrievalCache` 的内部简写，便于装配层注入。 */
  cache?: GatewayRetrievalCacheOptions | false;
  /** 缓存内部日志，不包含 query、缓存键或答案正文。 */
  log?: (message: string) => void;
  cacheLog?: (entry: CacheLogEntry) => void;
}

export interface GatewayRetrievalCacheOptions {
  enabled?: boolean;
  maxEntries?: number;
  ttlMs?: number;
  /** 检索策略版本，策略改变时应显式递增。 */
  policyVersion?: string;
  /** `buildRetrievalCacheKey` 使用的同名别名。 */
  retrievalPolicyVersion?: string;
}

const DEFAULT_CANDIDATE_LIMIT = 20;
const MAX_ERROR_LENGTH = 300;
const DEFAULT_SCOPES: readonly SourceScope[] = ['project', 'global'];
/** 多 source over-fetch 上限：global quota 过滤后仍要够 topK。 */
const OVERFETCH_CAP = 50;
const OVERFETCH_MULTIPLIER = 3;
const DEFAULT_GLOBAL_WEIGHT = 0.9;
const DEFAULT_GLOBAL_QUOTA = 2;
const DEFAULT_SOURCE_TIMEOUT_MS = 5_000;
const DEFAULT_RETRIEVAL_CACHE_MAX_ENTRIES = 64;
const DEFAULT_RETRIEVAL_CACHE_TTL_MS = 30_000;
const DEFAULT_RETRIEVAL_CACHE_NO_REVISION_TTL_MS = 5_000;

export class Gateway implements GatewayRunner {
  readonly documentRevision?: AbortSignal;
  readonly requireDsh: boolean;
  private readonly sources: readonly KbSource[];
  /** 旧 client 构造：单 source 且不做 project/scope 过滤（保持 M1.1 行为）。 */
  private readonly legacy: boolean;
  private readonly defaultProject: string | undefined;
  private readonly config: GatewayConfig;
  private readonly sections: SectionStore | undefined;
  private readonly poolWorkspaceSources: boolean;
  private readonly localRetrieval: LocalRetrievalOptions | undefined;
  private readonly retrievalCache: RequestCache<SearchResponse> | undefined;
  private readonly retrievalFlights: SingleFlight<SearchResponse> | undefined;
  private readonly cachePolicyVersion: string | undefined;
  private readonly logSink: ((message: string) => void) | undefined;
  private readonly cacheLogSink: ((entry: CacheLogEntry) => void) | undefined;
  private readonly cacheLoggingEnabled: boolean;
  private revisionAbortHandler: (() => void) | undefined;
  private retrievalCacheInvalidated = false;
  private disposed = false;
  private inFlight = 0;
  private readonly pending = new Set<Promise<void>>();

  constructor(options: GatewayOptions) {
    if (!options || !options.config) throw new Error('Gateway 需要 config');
    const hasClient = options.client !== undefined && options.client !== null;
    const hasSources = options.sources !== undefined && options.sources !== null;
    if (hasClient && hasSources) throw new Error('Gateway 的 client 与 sources 只能二选一');
    if (!hasClient && !hasSources) throw new Error('Gateway 需要 client 或 sources');
    if (hasSources && (!Array.isArray(options.sources) || options.sources.length === 0)) {
      throw new Error('Gateway 的 sources 不能为空');
    }
    this.legacy = hasClient;
    this.sources = hasClient
      ? [{ id: 'default', project: options.defaultProject ?? '', scope: 'project', client: options.client!, origin: options.client!.origin }]
      : options.sources!.map(source => ({ ...source, origin: source.origin ?? source.client.origin }));
    this.defaultProject = options.defaultProject;
    this.config = options.config;
    this.sections = options.sections;
    this.localRetrieval = options.localRetrieval;
    this.poolWorkspaceSources = options.poolWorkspaceSources === true;
    this.documentRevision = options.documentRevision;
    this.requireDsh = options.requireDsh === true;
    this.logSink = options.log;
    this.cacheLogSink = options.cacheLog;
    this.cacheLoggingEnabled = options.cacheLog !== undefined
      || (options.retrievalCache !== undefined && options.retrievalCache !== false)
      || (options.cache !== undefined && options.cache !== false);

    const cacheOptions = options.retrievalCache ?? options.cache;
    this.cachePolicyVersion = cacheOptions !== undefined && cacheOptions !== false
      ? cacheOptions.policyVersion ?? cacheOptions.retrievalPolicyVersion
      : undefined;
    if (cacheOptions !== undefined && cacheOptions !== false && cacheOptions.enabled !== false) {
      const maxEntries = cacheOptions.maxEntries ?? DEFAULT_RETRIEVAL_CACHE_MAX_ENTRIES;
      const requestedTtl = cacheOptions.ttlMs ?? DEFAULT_RETRIEVAL_CACHE_TTL_MS;
      const ttlMs = this.documentRevision === undefined
        ? Math.min(requestedTtl, DEFAULT_RETRIEVAL_CACHE_NO_REVISION_TTL_MS)
        : requestedTtl;
      try {
        this.retrievalCache = new RequestCache<SearchResponse>({
          maxEntries,
          ttlMs,
          clone: cloneSearchResponse,
        });
        this.retrievalFlights = new SingleFlight<SearchResponse>();
        if (this.documentRevision?.aborted) {
          this.retrievalCacheInvalidated = true;
        } else {
          const onAbort = (): void => {
            this.retrievalCacheInvalidated = true;
            this.retrievalCache?.clear();
            this.retrievalFlights?.clear();
          };
          this.documentRevision?.addEventListener('abort', onAbort, { once: true });
          this.revisionAbortHandler = onAbort;
        }
      } catch {
        // Invalid cache options or a primitive failure must leave retrieval on
        // the existing uncached path instead of changing its error semantics.
      }
    }
  }

  hasWorkspaceSource(id: string): boolean {
    return this.sources.some(source => source.id === id && source.enabled !== false && source.scope === 'project');
  }

  sectionsFor(context?: SearchContext): SectionStore {
    const workspace = context?.workspaceScope;
    const eligible = workspace
      ? this.eligibleSourcesForWorkspace(workspace.sourceIds, workspace.includeGlobal)
      : this.eligibleSources(context?.project ?? this.defaultProject, context?.scopes ?? DEFAULT_SCOPES);
    return scopedSections(this.sections, eligible, context);
  }

  async search(query: string, topK?: number, context?: SearchContext): Promise<SearchResponse> {
    return await this.trackInFlight(() => this.searchWithCache(query, topK, context));
  }

  private async searchWithCache(query: string, topK?: number, context?: SearchContext): Promise<SearchResponse> {
    const cache = this.retrievalCache;
    const flights = this.retrievalFlights;
    const trimmed = typeof query === 'string' ? query.trim() : '';
    const requestedTopK = positiveInt(topK ?? this.config.topK, positiveInt(this.config.topK, 5));
    // Gateway historically treats an explicitly empty scope or project as a real
    // no-source request. T00 normalizes those values to defaults for stable keys,
    // so bypass the cache here instead of allowing an incorrect collision.
    const cacheableContext = context?.scopes !== undefined && context.scopes.length === 0
      ? false
      : context?.project === ''
        ? false
        : true;
    if (this.disposed) {
      this.emitCacheLog({
        cacheLayer: 'retrieval', cacheStatus: 'bypass', cacheKeyVersion: retrievalCacheKeyVersion,
        cacheReason: 'disposed', cacheAgeMs: null, coalesced: false, savedCalls: 0,
      });
      return this.searchUncached(query, topK, context);
    }
    if (cache === undefined || flights === undefined || this.retrievalCacheInvalidated || !trimmed || !cacheableContext) {
      this.emitCacheLog({
        cacheLayer: 'retrieval',
        cacheStatus: 'bypass',
        cacheKeyVersion: retrievalCacheKeyVersion,
        cacheReason: this.retrievalCacheInvalidated || this.documentRevision?.aborted
          ? 'revision' : !cacheableContext ? 'permission' : !trimmed ? 'empty' : 'disabled',
        cacheAgeMs: null,
        coalesced: false,
        savedCalls: 0,
      });
      return this.searchUncached(query, topK, context);
    }

    const effectiveContext = this.contextForCache(context);
    try {
      const key = buildRetrievalCacheKey({
        query,
        topK: requestedTopK,
        context: effectiveContext,
        retrievalPolicyVersion: this.cachePolicyVersion,
      });
      const cached = cache.getWithAge(key);
      if (cached?.value !== undefined) {
        this.emitCacheLog({
          cacheLayer: 'retrieval', cacheStatus: 'hit', cacheKeyVersion: retrievalCacheKeyVersion,
          cacheReason: 'hit', cacheAgeMs: cached.ageMs, coalesced: false, savedCalls: 1,
        });
        return responseForRequest(cached.value, query);
      }
      const staleAgeMs = cached?.stale === true ? cached.ageMs : null;
      const flight = flights.run(key, async () => {
        const response = await this.searchUncached(query, topK, context);
        if (this.canCacheResponse(response)) {
          try {
            if (!this.retrievalCacheInvalidated && !this.documentRevision?.aborted) cache.put(key, response);
          } catch {
            // A cache failure must never change the retrieval result.
          }
        }
        return response;
      });
      const response = await flight.promise;
      const cacheReason = response.error !== undefined
        ? 'error'
        : response.degraded
          ? 'degraded'
          : response.partial === true
            ? 'partial'
            : 'miss';
      this.emitCacheLog({
        cacheLayer: 'retrieval',
        cacheStatus: staleAgeMs === null ? (flight.coalesced ? 'coalesced' : 'miss') : 'stale',
        cacheKeyVersion: retrievalCacheKeyVersion,
        cacheReason: staleAgeMs === null ? cacheReason : 'expired',
        cacheAgeMs: staleAgeMs,
        coalesced: flight.coalesced,
        savedCalls: flight.coalesced ? 1 : 0,
      });
      return responseForRequest(response, query);
    } catch {
      // Cache primitives are an optimization. Any cache/key/clone failure falls
      // back to the existing uncached retrieval path.
      return this.searchUncached(query, topK, context);
    }
  }

  async waitIdle(timeoutMs = 5_000): Promise<{ drained: boolean; inFlight: number }> {
    const result = await drainWithTimeout(async () => {
      while (this.pending.size > 0) await Promise.all([...this.pending]);
    }, { timeoutMs });
    return { drained: result.completed, inFlight: this.inFlight };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.retrievalFlights?.dispose();
    this.retrievalCache?.dispose();
    if (this.documentRevision !== undefined && this.revisionAbortHandler !== undefined) {
      this.documentRevision.removeEventListener('abort', this.revisionAbortHandler);
    }
  }

  private async trackInFlight<T>(task: () => Promise<T>): Promise<T> {
    let release = (): void => undefined;
    const signal = new Promise<void>(resolve => { release = resolve; });
    this.inFlight += 1;
    this.pending.add(signal);
    try {
      return await task();
    } finally {
      this.inFlight -= 1;
      this.pending.delete(signal);
      release();
    }
  }

  private emitCacheLog(entry: CacheLogEntry): void {
    if (!this.cacheLoggingEnabled) return;
    try {
      if (this.cacheLogSink !== undefined) this.cacheLogSink(entry);
      else this.logSink?.(serializeCacheLog(entry));
    } catch {
      // 可观测性故障不能改变检索语义。
    }
  }

  private contextForCache(context?: SearchContext): SearchContext | undefined {
    const project = context?.project ?? this.defaultProject;
    if (context === undefined && project === undefined) return undefined;
    return {
      ...(context ?? {}),
      ...(project === undefined ? {} : { project }),
    };
  }

  private canCacheResponse(response: SearchResponse): boolean {
    return response.degraded === false
      && response.partial !== true
      && response.error === undefined
      && response.results.length > 0;
  }

  private async searchUncached(query: string, topK?: number, context?: SearchContext): Promise<SearchResponse> {
    const startedAt = performance.now();
    const latencyMs = (): number => Math.round(performance.now() - startedAt);
    const trimmed = typeof query === 'string' ? query.trim() : '';
    if (!trimmed) {
      // 空查询没有检索意义，直接返回空结果（不计 degraded）。
      return { query, results: [], latencyMs: latencyMs(), degraded: false };
    }

    // 1) 选 source：enabled + scope + project 三重过滤；无匹配 source 显式报错，不静默空。
    //    内部 workspaceScope（工作区组检索）存在时改走按 id + global 选择，忽略 project/scopes。
    const scopes = context?.scopes ?? DEFAULT_SCOPES;
    const project = context?.project ?? this.defaultProject;
    const workspaceScope = context?.workspaceScope;
    const eligible = workspaceScope !== undefined
      ? this.eligibleSourcesForWorkspace(workspaceScope.sourceIds, workspaceScope.includeGlobal)
      : this.eligibleSources(project, scopes);
    const sourceIds = eligible.map((source) => source.id);
    if (eligible.length === 0) {
      // workspaceScope 无合格 source：返回空结果、无 error（不泄漏其它组，plan.md §3.3）。
      if (workspaceScope !== undefined) {
        return { query, results: [], latencyMs: latencyMs(), degraded: false };
      }
      return {
        query,
        results: [],
        latencyMs: latencyMs(),
        degraded: false,
        error: `no source for project/scopes: project=${project ?? '(none)'}, scopes=${scopes.join(',')}`,
      };
    }
    // 过滤后只剩一个 source 时按旧单 source 语义输出（不加 source 字段）。
    const single = eligible.length === 1;

    try {
      // 2) 并行 find；单 source 超时只算该 source 失败，不拖垮整次检索。
      const timeoutMs = positiveInt(this.config.sourceTimeoutMs, DEFAULT_SOURCE_TIMEOUT_MS);
      const readContent = this.sections === undefined;
      const candidateLimit = positiveInt(this.config.candidateLimit, DEFAULT_CANDIDATE_LIMIT);
      const queryLocal = localQuery(trimmed, timeoutMs, this.poolWorkspaceSources && !single ? eligible : undefined);
      const remote = await Promise.all(
        eligible.map(async (source): Promise<SourceOutcome> => {
          if (this.localRetrieval?.localOnly) return { source, docs: [] };
          try {
            if (source.client instanceof MarkdownClient) {
              return await withTimeout(queryLocal(source, this.sections?.embedded, candidateLimit), timeoutMs);
            }
            const docs = await withTimeout(
              source.client.find(trimmed, { limit: candidateLimit, readContent, signal: AbortSignal.timeout(timeoutMs) }),
              timeoutMs,
            );
            return { source, docs };
          } catch (error) {
            return { source, docs: [], error: describeError(error),
              httpStatus: error instanceof OpenVikingHttpError ? error.status : undefined };
          }
        }),
      );
      const options = this.localRetrieval;
      const outcomes = options
        ? remote.map(result => recallLocal(result, options, this.sections, trimmed, candidateLimit))
        : remote;
      // 故障源有新鲜的本地候选时允许参与精排，同时保留失败信息。
      const succeeded = outcomes.filter((outcome) => outcome.error === undefined || outcome.local);
      const failed = outcomes.filter((outcome) => outcome.error !== undefined);
      const local = options ? outcomes.flatMap(result => result.local ?? []) : [];
      const embeddedRetrieval = outcomes.flatMap(o => o.mode ? [{ sourceId: o.source.id, mode: o.mode }] : []);

      // 3) 三态：全部失败 → degraded；部分失败但有成功 source → partial + error。
      if (succeeded.length === 0) {
        return {
          query,
          results: [],
          latencyMs: latencyMs(),
          degraded: true,
          error: failureMessage(failed),
          ...(single ? {} : { sources: sourceIds }),
        };
      }

      // 4) 合并候选：多 source 才 annotate/去重；单 source 保持原 docs 语义。
      const reader = scopedSections(this.sections, eligible, context);
      let docs: readonly KbDoc[];
      if (single) {
        const source = eligible[0]!;
        docs = (succeeded[0]?.docs ?? []).map(doc => ({ ...doc, sourceId: source.id }));
        // 单 source 也可能是显式 global source（新配置）：仍按 globalWeight 降权。
        if (!this.legacy && source.scope === 'global') {
          const weight = globalWeightOf(this.config);
          docs = docs.map((doc) => ({ ...doc, sourceWeight: weight }));
        }
      } else {
        docs = this.mergeSourceDocs(succeeded);
      }

      // 5) 多 source 先 over-fetch（global quota 过滤后还要够 topK），再限额取前 topK。
      const failures = await this.fillMissingContent(docs, this.sections && reader, timeoutMs);
      for (const doc of docs) {
        if (!doc.content || !doc.sourceId || reader.getSections(doc.uri, doc.sourceId)) continue;
        const sections = parseSections(doc.uri, doc.content);
        if (this.sections || !single || new Set(sections.map(s => s.heading)).size !== sections.length) {
          reader.remember(doc.uri, doc.sourceId, doc.content, sections);
        }
      }
      const errors = [
        ...(failed.length ? [partialMessage(failed)] : []),
        ...(failures ? [`正文回填失败 ${failures}/${docs.length}`] : []),
      ];
      const requestedTopK = positiveInt(topK ?? this.config.topK, positiveInt(this.config.topK, 5));
      const rankLimit = single ? requestedTopK : Math.min(OVERFETCH_CAP, requestedTopK * OVERFETCH_MULTIPLIER);
      const scorers = local.length || embeddedRetrieval.length
        ? new Map(outcomes.map(row => [row.source.id, row.sectionScore]))
        : undefined;
      const ranked = rankSections(
        trimmed,
        docs,
        this.config,
        rankLimit,
        reader.getSections,
        scorers,
        context?.workspaceSeeds === true && requestedTopK > 5 && this.poolWorkspaceSources,
      );
      for (const hit of ranked) {
        if (hit.source && reader.isOnline(hit.uri, hit.source)) hit.indexed = false;
      }
      const results = single
        ? legacyHits(ranked)
        // globalQuota 只在“本次实际选中且可用（成功返回）的 project source >0”时施加：
        // 只有 global（如 scopes=['global']）或 project source 全部失败时，global 不限额，仍取 topK。
        : succeeded.some((outcome) => outcome.source.scope === 'project')
          ? takeWithGlobalQuota(ranked, requestedTopK, this.config)
          : ranked.slice(0, requestedTopK);
      const answer = buildAnswer(trimmed, results, docs, reader);
      const unavailable = (failures > 0 && failures === docs.length)
        || (failed.length === outcomes.length && results.length === 0);

      return {
        query,
        results,
        latencyMs: latencyMs(),
        degraded: unavailable,
        answer,
        ...(local.length ? { localRetrieval: local } : {}),
        ...(embeddedRetrieval.length ? { embeddedRetrieval } : {}),
        ...(errors.length ? { error: errors.join('; '), ...(!unavailable ? { partial: true } : {}) } : {}),
        ...(single ? {} : { sources: sourceIds }),
      };
    } catch (error) {
      return {
        query,
        results: [],
        latencyMs: latencyMs(),
        degraded: true,
        error: describeError(error),
        ...(single ? {} : { sources: sourceIds }),
      };
    }
  }

  /** 按 project/scopes 过滤可见 source；旧 client 构造不参与过滤（单 source 旧行为）。 */
  private eligibleSources(project: string | undefined, scopes: readonly SourceScope[]): KbSource[] {
    if (this.legacy) return [...this.sources];
    return this.sources.filter(
      (source) => source.enabled !== false
        && scopes.includes(source.scope)
        && (source.scope === 'global' || source.project === project),
    );
  }

  /**
   * 内部按 source id 集合 + 可选启用 global 选源（仅当 SearchContext.workspaceScope 存在时使用）：
   * - enabled 且（id ∈ sourceIds 或（includeGlobal 且 scope=global））；
   * - 同一 source 只计一次；先于 legacy 判断（client 构造也尊重限定）；
   * - 不回退到其它 project source，避免跨组泄漏。
   */
  private eligibleSourcesForWorkspace(sourceIds: readonly string[], includeGlobal: boolean): KbSource[] {
    const wanted = new Set(sourceIds);
    const seen = new Set<string>();
    const eligible: KbSource[] = [];
    for (const source of this.sources) {
      if (source.enabled === false) continue;
      if (seen.has(source.id)) continue;
      if (wanted.has(source.id) || (includeGlobal && source.scope === 'global')) {
        seen.add(source.id);
        eligible.push(source);
      }
    }
    return eligible;
  }

  /**
   * 多 source 候选合并：annotate 归属 + sourceWeight，按 (sourceId, uri) 去重，
   * 再按 index 缺 section 的文档回源补读正文。
   */
  private mergeSourceDocs(outcomes: readonly SourceOutcome[]): KbDoc[] {
    const weight = globalWeightOf(this.config);
    const merged: KbDoc[] = [];
    for (const { source, docs } of outcomes) {
      for (const doc of docs) {
        if (!doc || typeof doc.uri !== 'string' || doc.uri === '') continue;
        merged.push({
          ...doc,
          sourceId: source.id,
          project: source.project,
          scope: source.scope,
          ...(source.scope === 'global' ? { sourceWeight: weight } : {}),
        });
      }
    }
    return uniqueDocs(merged);
  }

  private async fillMissingContent(
    docs: readonly KbDoc[], reader: SectionStore | undefined, budgetMs: number,
  ): Promise<number> {
    if (!reader) return 0;
    const missing = docs.filter(doc => typeof doc.content !== 'string' && !reader.getSections(doc.uri, doc.sourceId));
    if (!missing.length) return 0;
    const clients = new Map(this.sources.map(source => [source.id, source.client]));
    const controller = new AbortController();
    let next = 0;
    let completed = 0;
    const worker = async () => {
      while (!controller.signal.aborted && next < missing.length) {
        const doc = missing[next++]!;
        const client = clients.get(doc.sourceId!);
        if (client instanceof MarkdownClient) continue;
        try {
          const content = await client?.readContent?.(doc.uri, controller.signal);
          if (typeof content === 'string' && !controller.signal.aborted) {
            doc.content = content;
            completed++;
          }
        } catch { /* Failed reads remain in the missing count. */ }
      }
    };
    try {
      await withTimeout(Promise.all(Array.from({ length: Math.min(4, missing.length) }, worker)), budgetMs);
    } catch {
      controller.abort();
    }
    return missing.length - completed;
  }
}

/** 缓存和每次请求都各自持有完整响应副本，避免 router/联邦层原地追加字段污染缓存。 */
function cloneSearchResponse(response: SearchResponse): SearchResponse {
  return structuredClone(response);
}

function responseForRequest(response: SearchResponse, query: string): SearchResponse {
  const copy = cloneSearchResponse(response);
  // exact query key 会折叠首尾和连续空白，但公开响应仍反映本次请求原文。
  copy.query = query;
  return copy;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function globalWeightOf(config: GatewayConfig): number {
  const value = config.globalWeight;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_GLOBAL_WEIGHT;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, MAX_ERROR_LENGTH);
}

function failureMessage(failed: readonly SourceOutcome[]): string {
  const first = failed[0];
  if (failed.length <= 1) return describeError(first?.error ?? 'unknown error');
  const detail = failed.map((item) => `${item.source.id}: ${item.error ?? 'unknown error'}`).join('; ');
  return describeError(`all sources failed: ${detail}`);
}

function partialMessage(failed: readonly SourceOutcome[]): string {
  const detail = failed.map((item) => `${item.source.id}: ${item.error ?? 'unknown error'}`).join('; ');
  return describeError(`partial source failure: ${detail}`);
}

function uniqueDocs(docs: readonly KbDoc[]): KbDoc[] {
  const unique = new Map<string, KbDoc>();
  for (const doc of docs) {
    const key = JSON.stringify([doc.sourceId, doc.uri]);
    if (!unique.has(key)) unique.set(key, doc);
  }
  return [...unique.values()];
}

/** 单源隐藏归属字段，保留精确章节指针。 */
function legacyHits(hits: readonly SearchHit[]): SearchHit[] {
  return hits.map((hit) => ({
    uri: hit.uri,
    heading: hit.heading,
    ...(hit.sectionId ? { sectionId: hit.sectionId } : {}),
    ...(hit.indexed === false ? { indexed: false } : {}),
    rank: hit.rank,
    score: hit.score,
    lexical: hit.lexical,
    snippet: hit.snippet,
  }));
}

/** 按 globalQuota 限额过滤 global 命中，再取前 topK 并重排 rank。 */
function takeWithGlobalQuota(
  hits: readonly SearchHit[],
  topK: number,
  config: GatewayConfig,
): SearchHit[] {
  const quota = nonNegativeInt(config.globalQuota, DEFAULT_GLOBAL_QUOTA);
  const picked: SearchHit[] = [];
  let globalCount = 0;
  for (const hit of hits) {
    if (hit.scope === 'global') {
      if (globalCount >= quota) continue;
      globalCount += 1;
    }
    picked.push({ ...hit, rank: picked.length + 1 });
    if (picked.length >= topK) break;
  }
  return picked;
}

/** 单 source 超时保护：超时后忽略该 source 的结果，避免拖垮整次检索的 p95。 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`source find timeout after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function buildAnswer(
  query: string,
  results: readonly SearchHit[],
  docs: readonly KbDoc[],
  store: SectionStore | undefined,
): SearchResponse['answer'] {
  if (results.length === 0) return undefined;
  const sections: AnswerSection[] = [];
  for (const result of results) {
    const heading = pointer(result);
    let text = store && lookup(store, result.uri, heading)?.text;
    if (!text && !result.sectionId) {
      const content = docs.find(doc => doc.uri === result.uri && (!result.source || doc.sourceId === result.source))?.content;
      if (content) text = lookup({ getSections: () => parseSections(result.uri, content) }, result.uri, heading)?.text;
    }
    if (typeof text === 'string' && text.trim()) {
      sections.push({ uri: result.uri, heading, text });
    }
  }
  if (sections.length === 0) return undefined;
  return distillAnswer(query, sections);
}
