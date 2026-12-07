/**
 * M1.3 记忆工具联邦：合并算法（Federation）+ 外层 wrapper（FederatedGateway）。
 *
 * 边界（plan §1.2 / §3）：
 * - 只读：本模块不触网、不落盘；真正的网络请求在适配器（T2/T3）里。
 * - 默认关闭：wrapper 未启用（config/context 任一关闭）、无工具、空查询、KB degraded/error 时
 *   直接返回内层响应对象，**零额外键、零记忆调用**（关闭态与 M0/M1.2 逐字一致）。
 * - 隔离：记忆源失败只进 response.federation.degraded/errors，绝不改写 KB 的
 *   results/degraded/partial/error，也不影响 HTTP 状态码。
 *
 * 合并算法（plan §3.2，顺序以 T4 任务书为准）：
 *   选源/target 解析 → 并行调用（单源超时）→ 校验/标准化 → 按 score 降序（同分工具序、
 *   entryId 字典序）→ toolId+entryId 去重（保留高分）→ per-tool quota → 总 maxRefs。
 */

import { withTimeout } from './sources/timeout.js';
import type {
  FederationOptions,
  FederationResult,
  FederationRunner,
  FederationStatus,
  GatewayRunner,
  MemorySearchOptions,
  MemoryToolSource,
  SearchContext,
  SearchResponse,
  ToolHit,
  ToolRef,
} from './types.js';

const DEFAULT_MAX_REFS = 3;
const DEFAULT_TIMEOUT_MS = 800;
const MAX_REFS_LIMIT = 10;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 10_000;
/** federation.errors 上限（plan §2.1）。 */
const MAX_ERRORS = 10;
/** 单条错误字符上限（plan §2.1）。 */
const MAX_ERROR_CHARS = 200;

/**
 * 联邦运行期工具：适配器（T2/T3）的 `MemoryToolSource` + 由配置派生的元数据。
 *
 * 注意：`MemoryToolSource` 本身不含 enabled/scopeMap/targetUri/quota/timeoutMs（适配器在内部
 * 解析 target），因此 Federation 通过这个结构可选的元数据决定「是否 skip / 是否继承 project /
 * 单工具超时与配额」。未提供任何元数据的工具（如纯 fake）会被照常调用，由适配器自行决定空结果。
 * T5 可用一个薄包装把配置元数据挂到适配器上：`{ id, search: adapter.search.bind(adapter), ...config }`。
 */
export interface FederationTool extends MemoryToolSource {
  /** false 时不调用、进 status.skipped（缺省 true）。 */
  enabled?: boolean;
  /** scopeMap 未命中时的默认 target_uri。 */
  targetUri?: string;
  /** project → target_uri；命中时该源只查映射根，命中条目 project 继承请求 project。 */
  scopeMap?: Record<string, string>;
  /** 单工具最多贡献条数（缺省 = federation.perToolLimit）。 */
  quota?: number;
  /** 单工具超时（ms，缺省 = federation.timeoutMs）。 */
  timeoutMs?: number;
}

/** 与 GatewayRunner 同形的 search 函数（便于测试/嵌入注入）。 */
export type GatewaySearchFunction = (
  query: string,
  topK?: number,
  context?: SearchContext,
) => Promise<SearchResponse>;

export type GatewayLike = GatewayRunner | GatewaySearchFunction;

interface ToolSelection {
  tool: FederationTool;
  /** 工具配置顺序（同分排序用）。 */
  order: number;
  /** target 是否来自 scopeMap 命中（命中时命中条目 project 继承请求 project）。 */
  fromScopeMap: boolean;
}

interface ToolOutcome {
  selection: ToolSelection;
  hits: readonly ToolHit[];
  /** 已格式化为 `<toolId>: <message>`（未截断）。 */
  error: string | undefined;
}

interface Candidate {
  ref: ToolRef;
  toolOrder: number;
}

/**
 * 联邦合并执行器：纯内存计算 + 并发调用工具；任何单工具失败/超时都不向外抛。
 * 关闭语义不在这里（由 FederatedGateway 决定是否调用）；空查询直接返回空结果、零工具调用。
 */
export class Federation implements FederationRunner {
  private readonly tools: readonly FederationTool[];
  private readonly maxRefs: number;
  private readonly perToolLimit: number;
  private readonly timeoutMs: number;

  constructor(options: FederationOptions) {
    if (!options || typeof options !== 'object') throw new TypeError('Federation 需要 options');
    const tools = options.tools;
    if (!Array.isArray(tools)) throw new TypeError('Federation.tools 需为数组');
    const seenIds = new Set<string>();
    const normalized: FederationTool[] = [];
    for (const [index, raw] of tools.entries()) {
      const tool = raw as FederationTool;
      if (!tool || typeof tool !== 'object') {
        throw new TypeError(`Federation.tools[${index}] 非法：应为对象`);
      }
      if (typeof tool.id !== 'string' || tool.id.trim() === '') {
        throw new Error(`Federation.tools[${index}].id 不能为空`);
      }
      if (typeof tool.search !== 'function') {
        throw new TypeError(`Federation.tools[${index}].search 需为函数`);
      }
      if (seenIds.has(tool.id)) throw new Error(`Federation 工具 id 重复: ${tool.id}`);
      seenIds.add(tool.id);
      normalized.push(tool);
    }
    this.tools = normalized;
    // 配置层（resolveMemoryTools）已校验；这里防御性再校验一次，非法一律抛错。
    this.maxRefs = integerInRange(options.maxRefs, 'maxRefs', 1, MAX_REFS_LIMIT, DEFAULT_MAX_REFS);
    this.perToolLimit = integerInRange(
      options.perToolLimit,
      'perToolLimit',
      1,
      MAX_REFS_LIMIT,
      this.maxRefs,
    );
    this.timeoutMs = integerInRange(
      options.timeoutMs,
      'timeoutMs',
      MIN_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
      DEFAULT_TIMEOUT_MS,
    );
  }

  async search(query: string, options: { project?: string } = {}): Promise<FederationResult> {
    const trimmed = typeof query === 'string' ? query.trim() : '';
    const requestedProject = typeof options.project === 'string' ? options.project.trim() : '';
    const project = requestedProject === '' ? undefined : requestedProject;
    // 空查询没有检索意义：零工具调用，也不产生 skipped（wrapper 通常已提前返回）。
    if (trimmed === '') return { refs: [], status: { tried: [], degraded: false } };

    // 1) 选源 / target 解析：禁用 → skip；有 target 元数据但解析不出目标 → skip（不跨项目查）。
    const selections: ToolSelection[] = [];
    const skipped: string[] = [];
    for (const [order, tool] of this.tools.entries()) {
      if (tool.enabled === false) {
        skipped.push(tool.id);
        continue;
      }
      const resolved = resolveTarget(tool, project);
      const hasTargetMetadata = tool.scopeMap !== undefined || tool.targetUri !== undefined;
      if (hasTargetMetadata && resolved.target === undefined) {
        skipped.push(tool.id);
        continue;
      }
      selections.push({ tool, order, fromScopeMap: resolved.fromScopeMap });
    }

    // 2) 并行调用（Q8：KB 完成后才启动；工具之间 Promise.all）。单源失败不影响其它源。
    const outcomes = await Promise.all(
      selections.map((selection) => this.callTool(selection, trimmed, project)),
    );

    const tried = selections.map((selection) => selection.tool.id);

    // 3) 校验/标准化 + 收集错误（只进 federation，不改 KB 字段）。
    let degraded = false;
    const errors: string[] = [];
    const candidates: Candidate[] = [];
    for (const outcome of outcomes) {
      if (outcome.error !== undefined) {
        degraded = true;
        if (errors.length < MAX_ERRORS) errors.push(truncate(outcome.error, MAX_ERROR_CHARS));
        continue;
      }
      for (const raw of outcome.hits) {
        const ref = normalizeHit(
          outcome.selection.tool.id,
          raw,
          outcome.selection.fromScopeMap ? project : undefined,
        );
        if (ref !== null) candidates.push({ ref, toolOrder: outcome.selection.order });
      }
    }
    const status: FederationStatus = {
      tried,
      ...(skipped.length > 0 ? { skipped } : {}),
      degraded,
      ...(errors.length > 0 ? { errors } : {}),
    };

    const quotaByTool = new Map<string, number>();
    for (const selection of selections) {
      quotaByTool.set(selection.tool.id, positiveInt(selection.tool.quota, this.perToolLimit));
    }
    // 4) 排序 → 去重 → per-tool quota → 总上限 → 投影（ToolRef 不含正文/内部字段）。
    return { refs: mergeCandidates(candidates, quotaByTool, this.perToolLimit, this.maxRefs), status };
  }

  /** 单工具调用：单源超时（withTimeout，错误信息 `timeout after <ms>ms (<toolId>)`）+ 失败兜底。 */
  private async callTool(
    selection: ToolSelection,
    query: string,
    project: string | undefined,
  ): Promise<ToolOutcome> {
    const tool = selection.tool;
    const timeoutMs = positiveInt(tool.timeoutMs, this.timeoutMs);
    const options: MemorySearchOptions = {
      // 只有 scopeMap 命中才把 project 下发给适配器（targetUri=全局记忆时不继承 project）。
      project: selection.fromScopeMap ? project : undefined,
      limit: this.perToolLimit,
      timeoutMs,
    };
    try {
      const hits = await withTimeout(tool.search(query, options), timeoutMs, tool.id);
      return { selection, hits: Array.isArray(hits) ? hits : [], error: undefined };
    } catch (error) {
      return { selection, hits: [], error: `${tool.id}: ${describeError(error)}` };
    }
  }
}

export interface FederatedGatewayOptions {
  /** 内层 KB 检索：GatewayRunner 实例或同形 search 函数。 */
  gateway: GatewayLike;
  /** 注入的联邦执行器（测试/自定义，与 tools 二选一）。 */
  federation?: FederationRunner;
  /** 记忆工具（T5 用 resolveMemoryTools 构造，与 federation 二选一）。 */
  tools?: readonly FederationTool[];
  /** toolRefs 总上限（缺省 3）；仅在用 tools 自建 Federation 时生效。 */
  maxRefs?: number;
  /** 每工具候选条数（缺省 = maxRefs）。 */
  perToolLimit?: number;
  /** 默认单工具超时（缺省 800ms）。 */
  timeoutMs?: number;
  /** 配置级开关（= config.federation.enabled）；缺省 false（安全侧：不显式开就不改变输出）。 */
  enabled?: boolean;
  /** 有效 project 缺省（context.project 缺省时使用）。 */
  defaultProject?: string;
  /** 失败源一行 warning（T5 接 console.error）；缺省静默，避免测试污染 stderr。 */
  warn?: (message: string) => void;
}

/**
 * 外层 wrapper：先原样调用内层 KB 检索，再（仅联邦启用且可用时）追加记忆工具候选。
 * 关闭/跳过分支一律**返回内层响应同一对象**（引用相等），保证零额外键与逐字一致。
 */
export class FederatedGateway implements GatewayRunner {
  private readonly gateway: GatewayRunner;
  private readonly federation: FederationRunner | undefined;
  /** 工具数；注入 federation 时未知，按「有工具」处理（Infinity）。0 表示开启但无工具 → 透传。 */
  private readonly toolCount: number;
  private readonly enabled: boolean;
  private readonly defaultProject: string | undefined;
  private readonly warn: ((message: string) => void) | undefined;

  constructor(options: FederatedGatewayOptions) {
    if (!options || typeof options !== 'object') throw new TypeError('FederatedGateway 需要 options');
    this.gateway = toGatewayRunner(options.gateway);
    const hasFederation = options.federation !== undefined;
    const hasTools = options.tools !== undefined;
    if (hasFederation && hasTools) {
      throw new Error('FederatedGateway 的 federation 与 tools 只能二选一');
    }
    if (!hasFederation && !hasTools) {
      throw new Error('FederatedGateway 需要 federation 或 tools');
    }
    if (hasFederation) {
      const injected = options.federation!;
      if (typeof injected.search !== 'function') {
        throw new TypeError('FederatedGateway.federation 需实现 search');
      }
      this.federation = injected;
      this.toolCount = Number.POSITIVE_INFINITY;
    } else {
      const tools = options.tools!;
      if (!Array.isArray(tools)) throw new TypeError('FederatedGateway.tools 需为数组');
      this.federation = new Federation({
        tools,
        maxRefs: options.maxRefs,
        perToolLimit: options.perToolLimit,
        timeoutMs: options.timeoutMs,
      });
      this.toolCount = tools.length;
    }
    this.enabled = options.enabled === true;
    this.defaultProject = normalizeOptionalString(options.defaultProject);
    this.warn = typeof options.warn === 'function' ? options.warn : undefined;
  }

  async search(query: string, topK?: number, context?: SearchContext): Promise<SearchResponse> {
    const startedAt = performance.now();
    const kbResponse = await this.gateway.search(query, topK, context);

    const requestFlag = context?.federation;
    const effectiveEnabled = typeof requestFlag === 'boolean' ? requestFlag : this.enabled;
    const trimmed = typeof query === 'string' ? query.trim() : '';
    // 关闭态 / 无工具 / 空查询：原对象直返（零额外键、零记忆工具调用）。
    if (!effectiveEnabled || this.toolCount === 0 || trimmed === '') return kbResponse;
    // KB 不可用（全部失败 no source）时联邦不「掩盖」故障、也不额外耗时；
    // 注意 partial=true（部分 source 失败但有结果）仍可用 → 联邦照常（plan §3.3）。
    if (kbResponse.degraded === true || (kbResponse.error !== undefined && kbResponse.partial !== true)) {
      return kbResponse;
    }
    const federation = this.federation;
    if (federation === undefined) return kbResponse;

    const project = typeof context?.project === 'string' ? context.project : this.defaultProject;
    let refs: ToolRef[] = [];
    let status: FederationStatus;
    try {
      const result = await federation.search(trimmed, { project });
      refs = Array.isArray(result.refs) ? result.refs : [];
      status = result.status;
    } catch (error) {
      // 防御：合并算法自身异常不能拖垮 KB 检索，只降级联邦并记录。
      status = { tried: [], degraded: true, errors: [truncate(`federation: ${describeError(error)}`, MAX_ERROR_CHARS)] };
    }

    if (this.warn !== undefined && Array.isArray(status.errors)) {
      for (const message of status.errors) this.warn(`[federation] ${message}`);
    }

    const response: SearchResponse = {
      ...kbResponse,
      latencyMs: Math.round(performance.now() - startedAt),
    };
    delete response.toolRefs;
    if (refs.length > 0) response.toolRefs = refs;
    response.federation = status;
    return response;
  }
}

/** 排序 → 去重 → per-tool quota → 总上限；返回投影后的 ToolRef 数组。 */
function mergeCandidates(
  candidates: readonly Candidate[],
  quotaByTool: ReadonlyMap<string, number>,
  perToolLimit: number,
  maxRefs: number,
): ToolRef[] {
  // score 降序；同分按工具配置顺序，再按 entryId 字典序（保证可复现）。
  const sorted = [...candidates].sort(compareCandidates);
  const seen = new Set<string>();
  const usedByTool = new Map<string, number>();
  const refs: ToolRef[] = [];
  for (const candidate of sorted) {
    if (refs.length >= maxRefs) break;
    const { ref } = candidate;
    const key = `${ref.toolId}\u0000${ref.entryId}`;
    // 已按分数降序，先出现即高分：重复 key 直接丢弃（保留高分）。
    if (seen.has(key)) continue;
    seen.add(key);
    const quota = quotaByTool.get(ref.toolId) ?? perToolLimit;
    const used = usedByTool.get(ref.toolId) ?? 0;
    if (used >= quota) continue;
    usedByTool.set(ref.toolId, used + 1);
    refs.push(ref);
  }
  return refs;
}

function compareCandidates(a: Candidate, b: Candidate): number {
  if (a.ref.score !== b.ref.score) return b.ref.score - a.ref.score;
  if (a.toolOrder !== b.toolOrder) return a.toolOrder - b.toolOrder;
  if (a.ref.entryId === b.ref.entryId) return 0;
  return a.ref.entryId < b.ref.entryId ? -1 : 1;
}

/** 校验单条命中并投影为 ToolRef；非法条目静默丢弃（不报错），不携带任何额外字段。 */
function normalizeHit(
  toolId: string,
  raw: unknown,
  inheritedProject: string | undefined,
): ToolRef | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const hit = raw as Partial<ToolHit>;
  if (typeof hit.entryId !== 'string' || hit.entryId.trim() === '') return null;
  if (typeof hit.score !== 'number' || !Number.isFinite(hit.score)) return null;
  if (typeof hit.title !== 'string') return null;
  if (typeof hit.snippet !== 'string') return null;
  const project = normalizeOptionalString(hit.project) ?? inheritedProject;
  const ref: ToolRef = {
    toolId,
    entryId: hit.entryId.trim(),
    title: hit.title,
    snippet: hit.snippet,
    score: hit.score,
  };
  if (project !== undefined) ref.project = project;
  return ref;
}

/** 解析工具目标：scopeMap[project] 优先，未命中回退 targetUri；都没有 → undefined（skip）。 */
function resolveTarget(
  tool: FederationTool,
  project: string | undefined,
): { target: string | undefined; fromScopeMap: boolean } {
  if (
    project !== undefined
    && tool.scopeMap !== undefined
    && Object.prototype.hasOwnProperty.call(tool.scopeMap, project)
  ) {
    const mapped = tool.scopeMap[project];
    const target = normalizeOptionalString(mapped);
    if (target !== undefined) return { target, fromScopeMap: true };
  }
  return { target: normalizeOptionalString(tool.targetUri), fromScopeMap: false };
}

function toGatewayRunner(input: GatewayLike): GatewayRunner {
  if (typeof input === 'function') return { search: input };
  if (input !== null && typeof input === 'object' && typeof input.search === 'function') return input;
  throw new TypeError('FederatedGateway 的 gateway 需为 GatewayRunner 或 search 函数');
}

function integerInRange(
  value: number | undefined,
  label: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Federation ${label} 需为 ${min}..${max} 的整数，实际: ${String(value)}`);
  }
  return value;
}

/** 只接受 > 0 的整数，否则回退（工具级元数据非法时不让整次检索失败）。 */
function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  return String(error);
}
