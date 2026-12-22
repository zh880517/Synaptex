import { currentVersion, documentVersion, sourceOrigin } from '../kb/pointer.js';
import { parseSections } from '../kb/section.js';
import { createKbClient, updateEmbedded, type IndexMode } from '../kb/embedded-retrieval.js';
import { MARKDOWN_URL } from '../kb/markdown.js';
import type { KbClient, KbFileRef, KbSourceConfig } from '../types.js';
import type { IndexStore } from './store.js';

export interface BuildIndexOptions {
  /** 本次构建归属的 source；缺省 'default'（旧单 KB 行为）。 */
  sourceId?: string;
  origin?: string;
  /** Multi-source rebuilds defer destructive cleanup until every source succeeds. */
  deferRemoval?: (present: ReadonlySet<string>) => void;
  /** 本次构建归属的 project；缺省 ''。 */
  project?: string;
  /** 并发读取文档数；OpenViking 本地服务，4~6 足够。 */
  concurrency?: number;
  /** 进度回调；失败文档不阻塞其他文档。 */
  onProgress?: (progress: { done: number; total: number; uri: string; skipped: boolean; failed: boolean }) => void;
}

export interface BuildIndexResult {
  /** 本次构建的 source；多 source 时 CLI 据此逐 source 输出。 */
  sourceId: string;
  total: number;
  indexed: number;
  skipped: number;
  removed: number;
  failed: Array<{ uri: string; error: string }>;
  /** 本 source 的文档/章节数（不是全库计数）。 */
  documents: number;
  sections: number;
}

/**
 * 从知识源全量/增量拉取文档并写入 SQLite 章节索引。
 *
 * 增量：modTime + size 未变则跳过读取；否则读正文算 sha256，未变仍跳过；
 * 文档消失则从索引删除（sections 级联）。单篇失败只记录，不中断整批。
 * 仅同一来源、同一地址、元数据齐全时允许直接跳过。
 */
export async function buildIndex(
  client: KbClient,
  store: IndexStore,
  options: BuildIndexOptions = {},
): Promise<BuildIndexResult> {
  if (!client.listFiles) throw new Error('KbClient 未实现 listFiles');
  if (!client.readContent) throw new Error('KbClient 未实现 readContent');
  const listFiles = client.listFiles.bind(client);
  const readContent = client.readContent.bind(client);
  const sourceId = options.sourceId ?? 'default';
  const project = options.project ?? '';
  const origin = options.origin ?? client.origin ?? '';

  const files = await listFiles();
  const present = new Set(files.map((file) => file.uri));
  if (present.size !== files.length || files.some(file => !file.uri?.trim())) {
    throw new Error('清单不完整：重复或无效 URI');
  }
  const concurrency = Math.max(1, Math.min(8, Math.floor(options.concurrency ?? 4)));
  const result: BuildIndexResult = {
    sourceId,
    total: files.length,
    indexed: 0,
    skipped: 0,
    removed: 0,
    failed: [],
    documents: 0,
    sections: 0,
  };

  let nextIndex = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= files.length) return;
      const file = files[index];
      if (!file) return;
      try {
        const row = store.getDocument(file.uri, sourceId);
        const existing = row?.origin === origin ? row : null;
        if (existing && currentVersion(existing.contentHash) && file.modTime?.trim() && file.size > 0 && existing.modTime === file.modTime && existing.size === file.size) {
          if (existing.project !== project) store.touchOwnership(file.uri, sourceId, project);
          result.skipped += 1;
          done += 1;
          options.onProgress?.({ done, total: files.length, uri: file.uri, skipped: true, failed: false });
          continue;
        }
        const content = await readContent(file.uri);
        const contentHash = documentVersion(content);
        if (existing && existing.contentHash === contentHash) {
          if (existing.project !== project) store.touchOwnership(file.uri, sourceId, project);
          result.skipped += 1;
          done += 1;
          options.onProgress?.({ done, total: files.length, uri: file.uri, skipped: true, failed: false });
          continue;
        }
        const sections = parseSections(file.uri, content);
        store.upsertDocument(file.uri, contentHash, file.modTime, file.size, content, sections, sourceId, project, origin);
        result.indexed += 1;
        done += 1;
        options.onProgress?.({ done, total: files.length, uri: file.uri, skipped: false, failed: false });
      } catch (error) {
        result.failed.push({ uri: file.uri, error: error instanceof Error ? error.message : String(error) });
        done += 1;
        options.onProgress?.({ done, total: files.length, uri: file.uri, skipped: false, failed: true });
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (options.deferRemoval) options.deferRemoval(present);
  else if (result.failed.length === 0) result.removed = store.deleteMissing(present, sourceId);
  const sourceCounts = store.countsBySource().find((item) => item.sourceId === sourceId);
  result.documents = sourceCounts?.documents ?? 0;
  result.sections = sourceCounts?.sections ?? 0;
  return result;
}

/** 供测试/状态展示：把文件清单转成可读摘要。 */
export function summarizeFiles(files: readonly KbFileRef[]): { total: number; withModTime: number } {
  return {
    total: files.length,
    withModTime: files.filter((file) => typeof file.modTime === 'string' && file.modTime.length > 0).length,
  };
}

// ---------------------------------------------------------------------------
// 多 source 批处理：`cli index` 与服务端 `POST /api/index/rebuild` 的**唯一**实现。
// 迁移自 `src/cli.ts`（M1.1 逐 source 构建 + 聚合 + 全部成功才 prune），行为逐字保留；
// CLI 只保留前置检查/旧文案与退出码（见 `src/cli.ts` 的 `commandIndex`）。
// ---------------------------------------------------------------------------

/** 与 `buildIndex` 的 `concurrency` 缺省一致（OpenViking 本机服务，4 足够）。 */
export const REBUILD_DEFAULT_CONCURRENCY = 4;

export interface RebuildProgress {
  sourceId: string;
  done: number;
  total: number;
  uri: string;
  skipped: boolean;
  failed: boolean;
}

export interface RebuildSourceOutcome {
  id: string;
  retrievalMode?: IndexMode;
  /** 该 source 顶层失败（构造 client / listFiles / 连接）；有值时计数全 0 且视为失败。 */
  error?: string;
  total: number;
  indexed: number;
  skipped: number;
  removed: number;
  failed: ReadonlyArray<{ uri: string; error: string }>;
  documents: number;
  sections: number;
}

export interface RebuildSourcesResult {
  /**
   * 全部 source 构建成功（含每篇文档）且清理未配置 source 未失败 → true。
   * **不**表示「配置已改变」或「prune 一定执行过」（局部重建 `only` 会跳过 prune，见 `prune`）。
   */
  ok: boolean;
  /** 与 `isMultiSourceRun(sources)` 同值（CLI 输出形态的唯一来源）。 */
  multi: boolean;
  /** 本次实际参与构建（enabled 且未被 `only` 过滤）的 source 数。 */
  enabledCount: number;
  sources: RebuildSourceOutcome[];
  totals: { total: number; indexed: number; skipped: number; removed: number; failed: number };
  prune: 'done' | 'skipped-failures' | 'skipped-requested';
  prunedDocuments: number;
  /**
   * prune 自身失败的原因（与 source 构建失败区分）；undefined = prune 未失败。
   * CLI 据此给出正确提示，而不是把所有失败都报成「有 source 索引失败」（审查 T4-F2）。
   */
  pruneError?: string;
  /** 给 HTTP/日志的错误摘要（形如 `sa: <message>`，与 CLI 的 `[sa] 失败: ...` 同源）。 */
  errors: string[];
}

export interface RebuildSourcesOptions {
  /** 全部已解析 source（含 disabled）：决定 prune 名单与 `multi`。 */
  sources: readonly KbSourceConfig[];
  store: IndexStore;
  /** 缺省 `REBUILD_DEFAULT_CONCURRENCY`。 */
  concurrency?: number;
  /** 只构建这些 id（其余跳过；**不影响** prune 名单）。 */
  only?: readonly string[];
  /** 缺省按源选择本地目录或 OpenViking。 */
  clientFor?: (source: KbSourceConfig) => KbClient;
  /** `sources.length <= 1` 时顶层失败：`'throw'`（CLI 旧语义，缺省）| `'record'`（HTTP）。 */
  onSingleFailure?: 'throw' | 'record';
  /** 缺省 true（= CLI 行为）；`false` 时不做全局清理（局部重建）。 */
  prune?: boolean;
  onSourceStart?: (source: KbSourceConfig) => void;
  onSourceDone?: (outcome: RebuildSourceOutcome) => void;
  onSourceFailed?: (source: KbSourceConfig, error: unknown) => void;
  onProgress?: (progress: RebuildProgress) => void;
  /**
   * P3：**真正执行 prune 之前**触发一次（失败/局部重建走 `skipped-*` 分支时不触发）。
   * 回调异常由 `safeCall` 吞掉，不影响构建结果。
   */
  onPruneStart?: () => void;
}

/**
 * CLI 旧口径：多源形态只看「配置里 source 总数 > 1」（**含** disabled）。
 * 这是 `index` 输出逐字不变的必要条件（单元素 `sources[]` 仍走单源文案），不要改成 enabled 计数。
 */
export function isMultiSourceRun(sources: readonly KbSourceConfig[]): boolean {
  return sources.length > 1;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 回调异常一律吞掉：一个日志/进度函数抛错不得中断整批构建（否则重建结果不可信）。 */
function safeCall(fn: (() => void) | undefined): void {
  if (fn === undefined) return;
  try {
    fn();
  } catch {
    // 忽略回调异常。
  }
}

/**
 * 逐 source 增量构建 + 聚合 + 条件 prune（**唯一**实现，CLI 与 HTTP 共用）。
 *
 * 语义（与迁移前的 `cli index` 完全一致）：
 * - source 之间**串行**、source 内 `buildIndex` 自带并发；增量口径由 `buildIndex` 决定；
 * - 顶层失败：多源记录后继续其它 source；单源缺省原样抛出（CLI `fatal:` 语义）；
 * - `ok === false`（任一 source 或任一文档失败）→ **不 prune**（磁盘处于部分更新状态，重跑即自愈）；
 * - prune 名单 = 全部已配置 source id（含 disabled），只有全成功才执行。
 */
export async function rebuildIndexForSources(options: RebuildSourcesOptions): Promise<RebuildSourcesResult> {
  const { sources, store } = options;
  const clientFor = options.clientFor ?? createKbClient;
  const concurrency = Math.max(1, Math.min(8, Math.floor(options.concurrency ?? REBUILD_DEFAULT_CONCURRENCY)));
  const only = options.only === undefined ? undefined : new Set(options.only);
  const multi = isMultiSourceRun(sources);
  const enabled = sources.filter((source) => source.enabled);
  const outcomes: RebuildSourceOutcome[] = [];
  const errors: string[] = [];
  const totals = { total: 0, indexed: 0, skipped: 0, removed: 0, failed: 0 };

  const pendingRemoval = new Map<string, ReadonlySet<string>>();
  for (const source of enabled) {
    if (only !== undefined && !only.has(source.id)) continue;
    safeCall(options.onSourceStart === undefined ? undefined : () => options.onSourceStart?.(source));

    let result: BuildIndexResult;
    let retrievalMode: IndexMode | undefined;
    try {
      result = await buildIndex(clientFor(source), store, {
        sourceId: source.id,
        origin: sourceOrigin(source),
        deferRemoval: multi && (!only || only.size > 1) ? present => pendingRemoval.set(source.id, present) : undefined,
        project: source.project,
        concurrency,
        onProgress: (progress) => {
          safeCall(
            options.onProgress === undefined
              ? undefined
              : () => options.onProgress?.({ sourceId: source.id, ...progress }),
          );
        },
      });
      if (source.baseUrl === MARKDOWN_URL) {
        retrievalMode = await updateEmbedded(store.embedded, source.id, sourceOrigin(source));
      }
    } catch (error) {
      const message = messageOf(error);
      // 单源顶层失败保持 CLI 旧语义：**不打印** `[id] 失败:` 行、不记 errors，原样上抛（`fatal:`）。
      // `record` 由 HTTP 使用（返回 ok:false 而非 500），多源则记录后继续其余 source。
      if (!multi && options.onSingleFailure !== 'record') throw error;
      errors.push(`${source.id}: ${message}`);
      safeCall(options.onSourceFailed === undefined ? undefined : () => options.onSourceFailed?.(source, error));
      outcomes.push({
        id: source.id,
        error: message,
        total: 0,
        indexed: 0,
        skipped: 0,
        removed: 0,
        failed: [],
        documents: 0,
        sections: 0,
      });
      continue;
    }

    const outcome: RebuildSourceOutcome = {
      id: source.id,
      ...(retrievalMode ? { retrievalMode } : {}),
      total: result.total,
      indexed: result.indexed,
      skipped: result.skipped,
      removed: result.removed,
      failed: result.failed,
      documents: result.documents,
      sections: result.sections,
    };
    // 累加发生在 `onSourceDone` 之前：与迁移前「先累加 totals、再打印完成行」的顺序一致。
    totals.total += outcome.total;
    totals.indexed += outcome.indexed;
    totals.skipped += outcome.skipped;
    totals.removed += outcome.removed;
    totals.failed += outcome.failed.length;
    outcomes.push(outcome);
    safeCall(options.onSourceDone === undefined ? undefined : () => options.onSourceDone?.(outcome));
  }

  let ok = outcomes.every((outcome) => outcome.error === undefined) && totals.failed === 0;
  if (ok && pendingRemoval.size > 0) {
    for (const outcome of outcomes) {
      const present = pendingRemoval.get(outcome.id);
      if (!present) continue;
      outcome.removed = store.deleteMissing(present, outcome.id);
      totals.removed += outcome.removed;
      const counts = store.countsBySource().find(row => row.sourceId === outcome.id);
      outcome.documents = counts?.documents ?? 0;
      outcome.sections = counts?.sections ?? 0;
    }
  }
  let prune: RebuildSourcesResult['prune'];
  let prunedDocuments = 0;
  let pruneError: string | undefined;
  if (options.prune === false) {
    prune = 'skipped-requested';
  } else if (!ok || sources.length === 0) {
    // 失败不做事务级回滚（每文档一个事务，磁盘是部分更新），唯一破坏性操作是 prune —— 这里跳过。
    prune = 'skipped-failures';
  } else {
    try {
      // P3：真实 prune 前的观测点（`safeCall` 保证回调抛错不影响构建）。
      safeCall(options.onPruneStart);
      prunedDocuments = store.deleteSourcesNotIn(sources.map((source) => source.id));
      prune = 'done';
    } catch (error) {
      pruneError = `清理未配置 source 失败: ${messageOf(error)}`;
      errors.push(pruneError);
      prune = 'skipped-failures';
      ok = false;
    }
  }

  return {
    ok,
    multi,
    enabledCount: outcomes.length,
    sources: outcomes,
    totals,
    prune,
    prunedDocuments,
    ...(pruneError === undefined ? {} : { pruneError }),
    errors,
  };
}
