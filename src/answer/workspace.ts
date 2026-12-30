import { DEFAULT_ANSWER } from './defaults.js';
import { AnswerEvidence, equivalentQuestion, WorkspaceAnswerCache } from './workspace-cache.js';
import { lookup, pointer, requestContext } from '../kb/pointer.js';
/**
 * workspace 分支编排（plan §7.1 / §9 / plan.md §3.6）：独立于 `AnswerService` 的可用性。
 *
 * 校验 workspace → 查映射（组 source +启用 global）→ 有组时 KB 检索一次（空/低分/degraded/
 * partial 都不弃权，seeds 交给 DSH）→ CodeGraph 状态检查（仅当 DSH 可用）→ 内嵌 DSH workspace
 * 流程 → 纯文本答案或 KB 回退信号（不携带代码结果/DSH 提示）。关闭 DSH 时在检索后直接回退 KB。
 */
import type {
  GatewayRunner,
  KbSourceConfig,
  SearchContext,
  SearchHit,
  SectionStore,
  WorkspaceAnswerInput,
  WorkspaceAnswerResult,
  WorkspaceAnswerRunner,
} from '../types.js';
import type { AnswerSection } from './distill.js';
import { WORKSPACE_ANSWER_TIMEOUT_MS, type WorkspaceDshRunner } from './types.js';
import type { CodeGraphBackend } from '../workspace/codegraph.js';
import type { CodeGraphDetector } from '../workspace/detect.js';
import type { GrepBackend } from '../workspace/grep.js';
import {
  WorkspaceInputError,
  workspacePathKey,
  validateWorkspaceInput,
  type WorkspaceEntry,
  type WorkspacesStore,
} from '../workspace/store.js';

export interface WorkspaceAnswerServiceDeps {
  gateway: GatewayRunner;
  sections: SectionStore | undefined;
  workspaces: WorkspacesStore;
  documents?: (root: string) => Promise<GatewayRunner | undefined>;
  /** 当前 source 列表（`resolveSources(config)`；只判存在性，不判 enabled）。 */
  sources: () => readonly KbSourceConfig[];
  codeGraph: CodeGraphDetector;
  codeGraphBackend?: CodeGraphBackend;
  grepBackend?: GrepBackend;
  /** 内嵌 DSH workspace runner；缺省/不可用仅回退 KB（不触发 CodeGraph 检测）。 */
  dsh?: WorkspaceDshRunner;
  /** 是否调用 DSH 生成工作区回答；缺省 true 以保持原行为。 */
  useDsh?: boolean;
  maxAnswerChars?: number;
  topKDefault?: number;
  log?: (line: string) => void;
  now?: () => number;
  /** 整体答案超时（毫秒）；生产默认五分钟，超时回退到 KB 命中。 */
  timeoutMs?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WorkspaceAnswerService implements WorkspaceAnswerRunner {
  private readonly deps: WorkspaceAnswerServiceDeps;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cache: WorkspaceAnswerCache;

  constructor(deps: WorkspaceAnswerServiceDeps) {
    this.deps = deps;
    this.log = deps.log ?? (() => undefined);
    this.now = deps.now ?? (() => Date.now());
    this.cache = new WorkspaceAnswerCache(this.now);
    const requested = deps.timeoutMs;
    this.timeoutMs = typeof requested === 'number'
      && (requested === Number.POSITIVE_INFINITY || (Number.isFinite(requested) && requested > 0))
      ? Math.floor(requested)
      : WORKSPACE_ANSWER_TIMEOUT_MS;
  }

  async answerWorkspace(input: WorkspaceAnswerInput): Promise<WorkspaceAnswerResult> {
    return this.runWorkspace(input, this.now(), true);
  }

  private async runWorkspace(input: WorkspaceAnswerInput, started: number, allowReuse: boolean): Promise<WorkspaceAnswerResult> {
    // 单一 deadline：从 workspace 请求入口起算，覆盖 KB 检索 + CodeGraph 检测/status/sync + DSH 全流程。
    const deadline = started + this.timeoutMs;
    const remaining = (): number => Math.max(0, deadline - this.now());
    const query = typeof input?.query === 'string' ? input.query : '';
    const validated = validateWorkspaceInput(input?.workspace);
    if (!validated.ok) throw new WorkspaceInputError(validated.message);
    const workspace = validated.path;
    const elapsed = (): number => Math.max(0, this.now() - started);

    // 配置存在时只用该工作区的独立库。失败不能悄悄退回全局或其它分支。
    let documentGateway: GatewayRunner | undefined;
    if (this.deps.documents) {
      try {
        documentGateway = await withWorkspaceTimeout(
          this.deps.documents(workspace), remaining(), '工作区正在建立索引，请稍后重试',
        );
      } catch (error) {
        throw new WorkspaceInputError('工作区文档索引不可用：' + errorMessage(error));
      }
    }
    const source = input.source;
    if (source !== undefined && !documentGateway?.hasWorkspaceSource?.(source)) {
      throw new WorkspaceInputError('指定的工作区文档来源不存在或未启用。');
    }
    const gateway = documentGateway ?? this.deps.gateway;
    let entry: WorkspaceEntry | undefined;
    try {
      if (!documentGateway) entry = this.deps.workspaces.resolve(workspace, this.deps.sources());
    } catch (error) {
      this.log(`[workspace] resolve mapping failed for ${workspace}: ${errorMessage(error)}`);
      entry = undefined;
    }
    if (input.projectBound && entry && workspacePathKey(entry.path) !== workspacePathKey(workspace)) entry = undefined;
    const kbContext = documentGateway ? requestContext({
      federation: false,
      ...(source === undefined ? {} : { workspaceScope: { sourceIds: [source], includeGlobal: false } }),
    })
      : entry ? requestContext({ workspaceScope: { sourceIds: [entry.group], includeGlobal: !input.projectBound }, federation: false })
        : undefined;
    const kbEnabled = kbContext !== undefined;

    // 2) 有组时 KB 检索一次；空/低分/degraded/partial 都不提前弃权。
    let results: SearchHit[] = [];
    let degraded = false;
    let partial = false;
    let sourcesField: string[] | undefined;
    let kbError: string | undefined;
    let seeds: AnswerSection[] = [];
    let deadlineExceeded = false;
    const topK = typeof input.topK === 'number' && Number.isFinite(input.topK) && input.topK >= 1
      ? Math.min(50, Math.floor(input.topK))
      : (this.deps.topKDefault ?? DEFAULT_ANSWER.candidateTopK);
    if (kbEnabled) {
      try {
        const response = await withWorkspaceTimeout(
          gateway.search(query, topK, documentGateway && this.deps.dsh && topK > 5
            ? { ...kbContext, workspaceSeeds: true } : kbContext),
          remaining(),
          'workspace kb search timeout',
        );
        results = Array.isArray(response.results) ? response.results : [];
        degraded = response.degraded === true;
        partial = response.partial === true;
        sourcesField = response.sources;
        kbError = response.error;
        seeds = this.collectSeeds(results, kbContext, documentGateway);
      } catch (error) {
        degraded = true;
        kbError = errorMessage(error).slice(0, 300);
        if (error instanceof WorkspaceDeadlineError) deadlineExceeded = true;
      }
    }

    const fallback = (timedOut = false): WorkspaceAnswerResult => {
      if (!timedOut && this.deps.useDsh !== false && (source !== undefined || documentGateway?.requireDsh)) {
        throw new WorkspaceInputError('DSH 未能生成答案，请检查模型设置或稍后重试。');
      }
      return {
        query,
        text: '',
        answered: false,
        results,
        degraded,
        ...(partial ? { partial: true } : {}),
        ...(sourcesField === undefined ? {} : { sources: sourcesField }),
        ...(kbError === undefined ? {} : { error: kbError }),
        ...(this.deps.useDsh === false ? { dshDisabled: true } : {}),
        ...(timedOut ? { timedOut: true } : {}),
        latencyMs: elapsed(),
      };
    };

    if (this.deps.useDsh === false) return fallback();

    // 3) 无 DSH（无 key/未注入）：仅回退 KB，不触发 CodeGraph 检测/代码读取。
    const dsh = this.deps.dsh;
    if (dsh === undefined) return fallback();
    if (deadlineExceeded || remaining() <= 0) {
      this.log(`[workspace] deadline exceeded before CodeGraph check for ${workspace}; fallback KB results=${results.length}`);
      return fallback(true);
    }

    // 4) CodeGraph 状态/新鲜度检查（每次请求一次；必要时 sync；失败清缓存）。
    let available = false;
    if (!documentGateway || input.projectBound) {
      try {
        const budget = Math.max(1, remaining());
        // 问答只读取 CodeGraph 状态，不主动同步过期索引。显式同步仍由 CodeGraph
        // 管理操作负责，避免一次提问被大型工作区的 sync 占满剩余预算。
        const status = await withWorkspaceTimeout(
          this.deps.codeGraph.checkStatus(workspace, budget),
          budget,
          'codegraph check timeout',
        );
        available = status.available === true;
      } catch (error) {
        this.log(`[workspace] codegraph check failed for ${workspace}: ${errorMessage(error)}`);
        available = false;
        if (error instanceof WorkspaceDeadlineError) deadlineExceeded = true;
      }
    }
    if (deadlineExceeded || remaining() <= 0) {
      this.log(`[workspace] deadline exceeded after CodeGraph check for ${workspace}; fallback KB results=${results.length}`);
      return fallback(true);
    }

    // 只有完成本轮授权、同步、检索及 CodeGraph 检查，才可以复用同范围的 DSH 答案。
    const useProjectCode = !!input.projectBound && available;
    const revision = allowReuse && input.conversation && !degraded && !partial && !kbError && query.trim()
      ? documentGateway?.documentRevision : undefined;
    const scope = JSON.stringify([input.conversation, workspacePathKey(workspace), source, topK,
      !!input.projectBound, available]);
    // 指代型追问依赖历史，不能仅凭相同文字复用另一轮的答案。
    const followup = /上[一个轮次文]|前面|刚才|接着|继续|上述|它|这个|那个|该[项条处]|那么|呢[？?]?$|\b(it|that|those|previous|above)\b/i.test(query);
    const key = revision && !followup && seeds.length && query.length <= 2000
      ? JSON.stringify([scope, equivalentQuestion(query)]) : '';
    const success = (text: string): WorkspaceAnswerResult => ({
      query, text, answered: true, results: [], degraded: false, latencyMs: elapsed(),
    });
    if (revision && key) {
      const budget = Math.min(5000, Math.floor(remaining() / 4));
      if (budget > 0) {
        const cached = await withWorkspaceTimeout(
          this.cache.get(revision, key, Date.now() + budget), budget, 'workspace cache check timeout',
        ).catch(() => undefined);
        if (cached && !revision.aborted) {
          this.log('[workspace] answer cache hit');
          return success(cached);
        }
      }
    }
    // 复核代码期间同步了新文档。沿用原截止时间，至多重新取一次证据。
    if (revision?.aborted) return this.runWorkspace(input, started, false);
    const evidence = revision ? new AnswerEvidence() : undefined;
    const { codeGraphBackend, grepBackend } = this.deps;
    // 5) 统一内嵌 DSH 带工具流程；失败/超时/空答案 → KB 回退信号（不带 DSH 错误）。
    try {
      const budget = Math.max(1, remaining());
      const text = await withWorkspaceTimeout(
        dsh.answerWorkspace({
          query,
          workspace,
          kbEnabled,
          ...(documentGateway ? { documentGateway } : {}),
          seeds,
          ...(kbContext === undefined ? {} : { kbContext }),
          detector: this.deps.codeGraph,
          codeGraphAvailable: available,
          useProjectCode,
          ...(revision && evidence && { continuity: { key: scope, revision, evidence, followup } }),
          ...(evidence && { onIncomplete: () => { evidence.incomplete = true; } }),
          ...(codeGraphBackend && { codeGraphBackend: evidence?.graph(codeGraphBackend) ?? codeGraphBackend }),
          ...(grepBackend && { grepBackend: evidence?.grep(grepBackend) ?? grepBackend }),
          ...(this.deps.maxAnswerChars === undefined ? {} : { maxAnswerChars: this.deps.maxAnswerChars }),
          timeoutMs: budget,
        }),
        budget,
        'workspace answer timeout',
      );
      const trimmed = typeof text === 'string' ? text.trim() : '';
      if (trimmed !== '') {
        const max = this.deps.maxAnswerChars ?? Number.POSITIVE_INFINITY;
        if (revision && key && evidence?.complete(useProjectCode) && trimmed.length < max
          && (useProjectCode || /\.md#[^\s）)]+/i.test(trimmed))) {
          this.cache.put(revision, key, trimmed, evidence);
        }
        return success(max === Number.POSITIVE_INFINITY ? trimmed : trimmed.slice(0, max));
      }
      this.log(`[workspace] DSH returned empty answer for ${workspace}; fallback KB results=${results.length}`);
    } catch (error) {
      const timedOut = remaining() <= 0 || isTimeoutError(error);
      this.log(`[workspace] DSH answer failed for ${workspace} (${errorMessage(error)}); fallback KB results=${results.length}`);
      if (timedOut) return fallback(true);
    }
    return fallback();
  }

  private collectSeeds(results: readonly SearchHit[], context?: SearchContext, local?: GatewayRunner): AnswerSection[] {
    const store = local ? local.sectionsFor?.(context) : this.deps.gateway.sectionsFor?.(context) ?? this.deps.sections;
    const seeds: AnswerSection[] = [];
    for (const result of results) {
      const section = store && lookup(store, result.uri, pointer(result));
      if (section) {
        seeds.push({ uri: result.uri, heading: pointer(result), text: section.text });
      } else if (typeof result.snippet === 'string' && result.snippet !== '') {
        seeds.push({ uri: result.uri, heading: pointer(result), text: result.snippet });
      }
    }
    return seeds;
  }
}

/**
 * 本文件的等待超时。用专用类型区分「预算到点」与下游自己抛的 error：
 * Date.now() 整数毫秒下，兼容定时器在 deadline 前不到 1ms 触发时 remaining() 可能仍为 1；
 * 若只看 remaining，会误进入下一阶段（KB 超时后还调 CodeGraph/DSH）。调用方以类型标记 deadlineExceeded。
 */
class WorkspaceDeadlineError extends Error {}

function isTimeoutError(error: unknown): boolean {
  return error instanceof WorkspaceDeadlineError || /(?:timeout|timed out|超时)/i.test(errorMessage(error));
}

/** 给某个 await 施加剩余预算；到点 reject（调用方统一转 KB 回退，不泄漏 DSH 文案）。 */
async function withWorkspaceTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (!Number.isFinite(timeoutMs)) return promise;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new WorkspaceDeadlineError(message)), Math.max(1, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 兼容旧命名。 */
export type WorkspaceAnswerDeps = WorkspaceAnswerServiceDeps;
