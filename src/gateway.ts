import { distillAnswer, type AnswerSection } from './answer/distill.js';
import { parseSections, rankSections } from './kb/section.js';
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

interface SourceOutcome {
  source: KbSource;
  docs: KbDoc[];
  error?: string;
}

export class Gateway implements GatewayRunner {
  private readonly sources: readonly KbSource[];
  /** 旧 client 构造：单 source 且不做 project/scope 过滤（保持 M1.1 行为）。 */
  private readonly legacy: boolean;
  private readonly defaultProject: string | undefined;
  private readonly config: GatewayConfig;
  private readonly sections: SectionStore | undefined;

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
      ? [{ id: 'default', project: options.defaultProject ?? '', scope: 'project', client: options.client! }]
      : options.sources!.map((source) => ({ ...source }));
    this.defaultProject = options.defaultProject;
    this.config = options.config;
    this.sections = options.sections;
  }

  async search(query: string, topK?: number, context?: SearchContext): Promise<SearchResponse> {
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
      const outcomes = await Promise.all(
        eligible.map(async (source): Promise<SourceOutcome> => {
          try {
            const docs = await withTimeout(
              source.client.find(trimmed, { limit: candidateLimit, readContent }),
              timeoutMs,
            );
            return { source, docs };
          } catch (error) {
            return { source, docs: [], error: describeError(error) };
          }
        }),
      );
      const succeeded = outcomes.filter((outcome) => outcome.error === undefined);
      const failed = outcomes.filter((outcome) => outcome.error !== undefined);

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
      let docs: readonly KbDoc[];
      if (single) {
        const source = eligible[0]!;
        docs = succeeded[0]?.docs ?? [];
        await this.fillMissingContent(docs, () => source.client);
        // 单 source 也可能是显式 global source（新配置）：仍按 globalWeight 降权。
        if (!this.legacy && source.scope === 'global') {
          const weight = globalWeightOf(this.config);
          docs = docs.map((doc) => ({ ...doc, sourceWeight: weight }));
        }
      } else {
        docs = await this.mergeSourceDocs(succeeded);
      }

      // 5) 多 source 先 over-fetch（global quota 过滤后还要够 topK），再限额取前 topK。
      const requestedTopK = positiveInt(topK ?? this.config.topK, positiveInt(this.config.topK, 5));
      const rankLimit = single ? requestedTopK : Math.min(OVERFETCH_CAP, requestedTopK * OVERFETCH_MULTIPLIER);
      const ranked = rankSections(
        trimmed,
        docs,
        this.config,
        rankLimit,
        this.sections ? (uri) => this.sections!.getSections(uri) : undefined,
      );
      const results = single
        ? legacyHits(ranked)
        // globalQuota 只在“本次实际选中且可用（成功返回）的 project source >0”时施加：
        // 只有 global（如 scopes=['global']）或 project source 全部失败时，global 不限额，仍取 topK。
        : succeeded.some((outcome) => outcome.source.scope === 'project')
          ? takeWithGlobalQuota(ranked, requestedTopK, this.config)
          : ranked.slice(0, requestedTopK);
      const answer = buildAnswer(trimmed, results, docs, this.sections);

      if (single) {
        return { query, results, latencyMs: latencyMs(), degraded: false, answer };
      }
      return {
        query,
        results,
        latencyMs: latencyMs(),
        degraded: false,
        answer,
        // 部分 source 失败但有结果：degraded 仍为 false，由 partial 标记覆盖面不全。
        ...(failed.length > 0 ? { partial: true, error: partialMessage(failed) } : {}),
        sources: sourceIds,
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
   * 多 source 候选合并：annotate 归属 + sourceWeight，uri 去重（project 优先），
   * 再按 index 缺 section 的文档回源补读正文。
   */
  private async mergeSourceDocs(outcomes: readonly SourceOutcome[]): Promise<KbDoc[]> {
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
    const docs = dedupeByUriPreferProject(merged);
    const clients = new Map(outcomes.map((outcome) => [outcome.source.id, outcome.source.client]));
    await this.fillMissingContent(docs, (doc) => (doc.sourceId === undefined ? undefined : clients.get(doc.sourceId)));
    return docs;
  }

  /** 索引命中但缺 section 的文档，回退到 readContent 补读（索引尚未刷新时）。 */
  private async fillMissingContent(
    docs: readonly KbDoc[],
    clientFor: (doc: KbDoc) => KbClient | undefined,
  ): Promise<void> {
    if (!this.sections) return;
    for (const doc of docs) {
      if (typeof doc.content === 'string') continue;
      if (this.sections.getSections(doc.uri) !== null) continue;
      const client = clientFor(doc);
      const readContent = client?.readContent?.bind(client);
      if (!readContent) continue;
      try {
        doc.content = await readContent(doc.uri);
      } catch {
        // 单篇回填失败不影响其他候选。
      }
    }
  }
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

/** uri 跨 source 去重：project 优先，global 重复丢弃；同 scope 保留先到的。 */
function dedupeByUriPreferProject(docs: readonly KbDoc[]): KbDoc[] {
  const byUri = new Map<string, KbDoc>();
  for (const doc of docs) {
    const existing = byUri.get(doc.uri);
    if (!existing) {
      byUri.set(doc.uri, doc);
      continue;
    }
    if (existing.scope === 'global' && doc.scope === 'project') byUri.set(doc.uri, doc);
  }
  return [...byUri.values()];
}

/** 单 source 输出与 M1.1 逐字一致：剥离候选可能自带的归属字段，只保留旧 6 字段。 */
function legacyHits(hits: readonly SearchHit[]): SearchHit[] {
  return hits.map((hit) => ({
    uri: hit.uri,
    heading: hit.heading,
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
  docs: readonly { uri: string; content?: string }[],
  store: SectionStore | undefined,
): SearchResponse['answer'] {
  if (results.length === 0) return undefined;
  const docsByUri = new Map(docs.map((doc) => [doc.uri, doc]));
  const sections: AnswerSection[] = [];
  for (const result of results) {
    let text: string | undefined;
    if (store) {
      text = store.getSections(result.uri)?.find((section) => section.heading === result.heading)?.text;
    } else {
      const content = docsByUri.get(result.uri)?.content;
      if (typeof content === 'string') {
        text = parseSections(result.uri, content).find((section) => section.heading === result.heading)?.text;
      }
    }
    if (typeof text === 'string' && text.trim()) {
      sections.push({ uri: result.uri, heading: result.heading, text });
    }
  }
  if (sections.length === 0) return undefined;
  return distillAnswer(query, sections);
}
