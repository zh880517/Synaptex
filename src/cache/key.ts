import type {
  AnswerMode,
  CitationCheckMode,
  SearchContext,
  SourceScope,
  WorkspaceScope,
} from '../types.js';
import {
  answerCacheKeyVersion,
  answerCacheVersion,
  retrievalCacheKeyVersion,
  retrievalPolicyVersion as defaultRetrievalPolicyVersion,
} from './version.js';

/** Gateway 配置缺省 topK。调用方有实例级配置时应传入已解析的实际值。 */
export const DEFAULT_RETRIEVAL_TOP_K = 5;
export const DEFAULT_SCOPES: readonly SourceScope[] = Object.freeze(['global', 'project']);

/** SearchContext 的完全显式、可序列化表示。 */
export interface NormalizedWorkspaceScope {
  sourceIds: readonly string[];
  includeGlobal: boolean;
}

export interface NormalizedSearchContext {
  project: string | null;
  scopes: readonly SourceScope[];
  workspaceScope: NormalizedWorkspaceScope | null;
  federation: boolean;
  workspaceSeeds: boolean;
}

/** 检索缓存键输入。source 配置由缓存实例绑定，不在此重复编码。 */
export interface RetrievalCacheKeyInput {
  query: string;
  topK?: number | null;
  /** 实例配置解析出的 topK，用于解释省略的请求 topK。 */
  defaultTopK?: number;
  context?: SearchContext | null;
  retrievalPolicyVersion?: string;
  knowledgeRevisionToken?: string | number | null;
}

/** 答案缓存键输入。modelId 与 promptVersion 必须来自稳定的装配配置。 */
export interface AnswerCacheKeyInput {
  retrievalKey: string | RetrievalCacheKeyInput;
  mode?: AnswerMode;
  answerMode?: AnswerMode;
  useDsh: boolean;
  modelId: string;
  promptVersion: string;
  citationCheck: CitationCheckMode;
  /** 影响答案筛选的稳定 citation 配置，避免不同阈值共享结果。 */
  citationConfig?: unknown;
  /** 便于调用方直接表达当前两个 citation 阈值。 */
  citationMinSupport?: number;
  citationKeepSupport?: number;
  answerConfigVersion?: string;
  /** `answerCacheVersion` 的显式别名，便于装配层表达版本来源。 */
  answerCacheVersion?: string;
}

/** Unicode NFC、首尾空白和连续空白归一化，保留大小写与其它字符语义。 */
export function normalizeExactQuery(query: string): string {
  return query.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

/** 归一化 topK，和 Gateway 的正整数回退语义保持一致。 */
export function normalizeTopK(
  topK: number | null | undefined,
  defaultTopK: number = DEFAULT_RETRIEVAL_TOP_K,
): number {
  const fallback = validTopK(defaultTopK) ? defaultTopK : DEFAULT_RETRIEVAL_TOP_K;
  return validTopK(topK) ? topK : fallback;
}

function validTopK(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isSafeInteger(value) && value > 0;
}

/** scopes 按稳定顺序排序并去重，缺省和空数组使用 Gateway 的默认范围。 */
export function normalizeScopes(scopes?: readonly SourceScope[] | null): readonly SourceScope[] {
  const values = scopes === undefined || scopes === null || scopes.length === 0 ? DEFAULT_SCOPES : scopes;
  const result = new Set<SourceScope>();
  for (const scope of values) {
    if (scope !== 'project' && scope !== 'global') {
      throw new TypeError(`invalid source scope: ${String(scope)}`);
    }
    result.add(scope);
  }
  return Object.freeze([...result].sort());
}

/** workspace source id 集合按稳定顺序排序并去重。 */
export function normalizeWorkspaceScope(
  scope?: WorkspaceScope | null,
): NormalizedWorkspaceScope | null {
  if (scope === undefined || scope === null) return null;
  const sourceIds = [...new Set(scope.sourceIds)].sort();
  return Object.freeze({
    sourceIds: Object.freeze(sourceIds),
    includeGlobal: scope.includeGlobal === true,
  });
}

/** 把 SearchContext 的缺省字段展开成单一可比较表示。 */
export function normalizeSearchContext(context?: SearchContext | null): NormalizedSearchContext {
  const project = context?.project === undefined || context.project === '' ? null : context.project;
  return Object.freeze({
    project,
    scopes: normalizeScopes(context?.scopes),
    workspaceScope: normalizeWorkspaceScope(context?.workspaceScope),
    federation: context?.federation === true,
    workspaceSeeds: context?.workspaceSeeds === true,
  });
}

/** 对数组和对象递归排序后序列化，避免字段插入顺序影响内部键。 */
export function stableSerialize(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function stableValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort().map((key) => [key, stableValue(record[key])]),
    );
  }
  return value;
}

/** JSON 数组序列化的键别名。所有内部键字段均已显式规范化。 */
export function stableCacheKey(parts: readonly unknown[]): string {
  return stableSerialize(parts);
}

function retrievalInput(
  inputOrQuery: RetrievalCacheKeyInput | string,
  topK?: number | null,
  context?: SearchContext | null,
): RetrievalCacheKeyInput {
  return typeof inputOrQuery === 'string'
    ? { query: inputOrQuery, topK, context }
    : inputOrQuery;
}

/** 构造检索键，保留 exact query 的大小写和符号语义。 */
export function buildRetrievalCacheKey(input: RetrievalCacheKeyInput): string;
export function buildRetrievalCacheKey(
  query: string,
  topK?: number | null,
  context?: SearchContext | null,
): string;
export function buildRetrievalCacheKey(
  inputOrQuery: RetrievalCacheKeyInput | string,
  topK?: number | null,
  context?: SearchContext | null,
): string {
  const input = retrievalInput(inputOrQuery, topK, context);
  const normalizedContext = normalizeSearchContext(input.context);
  return stableCacheKey([
    retrievalCacheKeyVersion,
    normalizeExactQuery(input.query),
    normalizeTopK(input.topK, input.defaultTopK),
    normalizedContext.project,
    normalizedContext.scopes,
    normalizedContext.workspaceScope === null
      ? null
      : [normalizedContext.workspaceScope.sourceIds, normalizedContext.workspaceScope.includeGlobal],
    normalizedContext.federation,
    normalizedContext.workspaceSeeds,
    input.retrievalPolicyVersion ?? defaultRetrievalPolicyVersion,
    input.knowledgeRevisionToken ?? null,
  ]);
}

/** 简短别名，供缓存接线处使用。 */
export const retrievalCacheKey = buildRetrievalCacheKey;

function answerInput(
  inputOrRetrieval: AnswerCacheKeyInput | string,
  mode?: AnswerMode,
  useDsh?: boolean,
  modelId?: string,
  promptVersion?: string,
  citationCheck?: CitationCheckMode,
  answerConfigVersion?: string,
): AnswerCacheKeyInput {
  if (typeof inputOrRetrieval !== 'string') return inputOrRetrieval;
  if (useDsh === undefined || modelId === undefined || promptVersion === undefined || citationCheck === undefined) {
    throw new TypeError('answer cache key requires useDsh, modelId, promptVersion and citationCheck');
  }
  return {
    retrievalKey: inputOrRetrieval,
    mode,
    useDsh,
    modelId,
    promptVersion,
    citationCheck,
    answerConfigVersion,
  };
}

/** 构造答案键，检索键作为一个完整字段再叠加回答配置。 */
export function buildAnswerCacheKey(input: AnswerCacheKeyInput): string;
export function buildAnswerCacheKey(
  retrievalKey: string,
  mode: AnswerMode | undefined,
  useDsh: boolean,
  modelId: string,
  promptVersion: string,
  citationCheck: CitationCheckMode,
  answerConfigVersion?: string,
): string;
export function buildAnswerCacheKey(
  inputOrRetrieval: AnswerCacheKeyInput | string,
  mode?: AnswerMode,
  useDsh?: boolean,
  modelId?: string,
  promptVersion?: string,
  citationCheck?: CitationCheckMode,
  answerConfigVersion?: string,
): string {
  const input = answerInput(
    inputOrRetrieval,
    mode,
    useDsh,
    modelId,
    promptVersion,
    citationCheck,
    answerConfigVersion,
  );
  const retrievalKey = typeof input.retrievalKey === 'string'
    ? input.retrievalKey
    : buildRetrievalCacheKey(input.retrievalKey);
  if (typeof input.modelId !== 'string' || input.modelId.trim() === '') {
    throw new TypeError('answer cache key requires non-empty modelId');
  }
  if (typeof input.promptVersion !== 'string' || input.promptVersion.trim() === '') {
    throw new TypeError('answer cache key requires non-empty promptVersion');
  }
  const configVersion = input.answerConfigVersion ?? input.answerCacheVersion ?? answerCacheVersion;
  if (typeof configVersion !== 'string' || configVersion.trim() === '') {
    throw new TypeError('answer cache key requires non-empty answerConfigVersion');
  }
  return stableCacheKey([
    answerCacheKeyVersion,
    retrievalKey,
    input.answerMode ?? input.mode ?? 'auto',
    input.useDsh,
    input.modelId,
    input.promptVersion,
    input.citationCheck,
    input.citationConfig ?? {
      citationMinSupport: input.citationMinSupport ?? null,
      citationKeepSupport: input.citationKeepSupport ?? null,
    },
    configVersion,
  ]);
}

/** 简短别名，供答案缓存接线处使用。 */
export const answerCacheKey = buildAnswerCacheKey;
