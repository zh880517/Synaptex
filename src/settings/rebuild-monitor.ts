/**
 * 索引重建的进度/历史记录器（Phase 2 P3，S1）。
 *
 * 定位：**既有 `POST /api/index/rebuild` 的旁路观测**——不改请求/响应/状态码，只把状态机与历史
 * 暴露给 `GET /api/index/rebuild/status|history`（S3）与页面轮询（S4）。方案见
 * `.tmp/m2/reports/p3-plan.md` §4/§5。
 *
 * 三条硬约束：
 * 1. **监控永不抛**：`run.*` 全部内部 try/catch；`succeed/fail` 里的历史写入是 best-effort
 *    （失败只记 `lastHistoryError` + 一行日志），绝不把成功变失败。
 * 2. **构造期零 IO**：只做 `dataDir`/`historyPath` 的路径守卫；`status()` 纯内存；
 *    只有 `history()` 与 `succeed/fail` 才读写文件（保护既有 `startService` 测试不被拖去读写）。
 * 3. **不泄漏**：历史里的错误摘要经 URL userinfo 脱敏 + 控制字符清洗 + 单行 + ≤300 字符 + ≤5 条；
 *    `sourceId` 同样清洗并截断 64；不写 `err.stack`、请求头、配置值、文件内容。
 *
 * 状态机：`idle → running(phase=starting|building|pruning) → succeeded|failed`；
 * `begin` 只应在 `sources.rebuild()` **拿到互斥之后**调用（并发第二次 `EBUSY` 不进入状态机）。
 */
import path from 'node:path';
import {
  isStrictlyInside,
  nodeFileOps,
  readConfigDocument,
  serializeConfig,
  systemTimers,
  writeConfigAtomic,
} from './config-store.js';
import { SettingsError } from './errors.js';
import { redactTextUserinfo } from './diff.js';
import type { FileOps, TimerApi } from './types.js';
import type {
  RebuildProgress,
  RebuildSourceOutcome,
  RebuildSourcesResult,
} from '../index/build.js';

// ---------------------------------------------------------------------------
// 常量与类型
// ---------------------------------------------------------------------------

export const REBUILD_HISTORY_FILE_NAME = 'index-history.json';
export const REBUILD_HISTORY_MAX_ENTRIES = 50;
export const REBUILD_HISTORY_VIEW_LIMIT_DEFAULT = 20;
export const REBUILD_HISTORY_VIEW_LIMIT_MAX = 50;
/** 历史里每条运行最多保留的错误摘要条数。 */
export const REBUILD_ERROR_MAX = 5;
/** 每条摘要最多字符数（超出加省略号）。 */
export const REBUILD_ERROR_CHARS = 300;
/** `sourceId` 在历史/状态里的最大长度。 */
export const REBUILD_SOURCE_ID_CHARS = 64;
/** 状态视图里最多返回的错误条数。 */
const STATUS_ERROR_MAX = 3;

export type RebuildState = 'idle' | 'running' | 'succeeded' | 'failed';
export type RebuildPhase = 'idle' | 'starting' | 'building' | 'pruning' | 'finished' | 'failed';
export type RebuildRunOutcome = 'ok' | 'partial' | 'failed';

export interface RebuildTotals {
  total: number;
  indexed: number;
  skipped: number;
  removed: number;
  failed: number;
}

/** `GET /api/index/rebuild/status` 的响应（纯内存快照）。 */
export interface RebuildStatusView {
  state: RebuildState;
  phase: RebuildPhase;
  /** null = 未产生结果（idle / running / 抛错失败）；false = 完成但存在失败项（partial）。 */
  ok: boolean | null;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number | null;
  sourceId: string | null;
  sourceCount: number;
  currentSource: string | null;
  progress: { done: number; total: number; uri: string | null } | null;
  totals: RebuildTotals;
  errors: string[];
}

/** 历史文件里的一条（也是 `GET /api/index/rebuild/history` 的 item）。 */
export interface RebuildHistoryEntry {
  startedAt: string;
  finishedAt: string;
  elapsedMs: number;
  outcome: RebuildRunOutcome;
  sourceId: string | null;
  sourceCount: number;
  totals: RebuildTotals;
  prune: 'done' | 'skipped-failures' | 'skipped-requested' | null;
  prunedDocuments: number;
  errors: string[];
}

export interface RebuildHistoryView {
  items: RebuildHistoryEntry[];
  /** 过滤后的全量条数（未按 limit 截断）。 */
  total: number;
  /** 本次生效的 limit（钳位后）。 */
  limit: number;
  warnings: string[];
  storage: { path: string; maxEntries: number; exists: boolean };
}

export interface RebuildMonitorHistoryOptions {
  /** 任意值；内部钳位为 1..50，非法/缺省 → 20。 */
  limit?: unknown;
}

export interface RebuildBeginInput {
  startedAtMs: number;
  sourceId: string | null;
  sourceCount: number;
}

export interface RebuildRun {
  sourceStart(sourceId: string): void;
  progress(progress: RebuildProgress): void;
  sourceDone(outcome: RebuildSourceOutcome): void;
  sourceFailed(sourceId: string, error: unknown): void;
  pruning(): void;
  /** 完成（`result.ok` 决定 succeeded/failed）；内部写历史，永不抛。 */
  succeed(result: RebuildSourcesResult, elapsedMs: number): void;
  /** 抛错失败；内部写历史，永不抛。 */
  fail(error: unknown, elapsedMs: number): void;
}

export interface RebuildMonitorDeps {
  /** `<dataDir>`；历史文件默认放它下面，构造期只做路径守卫（零 IO）。 */
  dataDir: string;
  /** 测试注入；缺省 `<dataDir>/index-history.json`。 */
  historyPath?: string;
  fs?: FileOps;
  timers?: TimerApi;
  now?: () => number;
  maxEntries?: number;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

export interface RebuildMonitor {
  status(): RebuildStatusView;
  history(options?: RebuildMonitorHistoryOptions): RebuildHistoryView;
  begin(input: RebuildBeginInput): RebuildRun;
}

// ---------------------------------------------------------------------------
// 文本清洗（脱敏/截断）
// ---------------------------------------------------------------------------

/**
 * 文本清洗（脱敏/截断）。
 *
 * 任意文本里的 URL userinfo 脱敏（`//u:p@h` → `//***@h`）**不在这里实现**：单点定义在
 * `settings/diff.ts` 的 `redactTextUserinfo`（P3 审查 F7），本文件只 import 复用。
 */

/** 单行化 + 脱敏 + 截断（错误摘要的统一口径）。 */
function sanitizeSummary(text: unknown): string {
  const raw = text instanceof Error ? text.message : String(text);
  const cleaned = redactTextUserinfo(raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= REBUILD_ERROR_CHARS) return cleaned;
  return `${cleaned.slice(0, REBUILD_ERROR_CHARS - 1)}…`;
}

/** `sourceId` 清洗与截断（64）。 */
function sanitizeSourceId(value: unknown): string {
  const cleaned = sanitizeSummary(value).slice(0, REBUILD_SOURCE_ID_CHARS);
  return cleaned;
}

function sanitizeErrors(list: readonly unknown[], max = REBUILD_ERROR_MAX): string[] {
  const out: string[] = [];
  for (const item of list) {
    const text = sanitizeSummary(item);
    if (text === '') continue;
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function zeroTotals(): RebuildTotals {
  return { total: 0, indexed: 0, skipped: 0, removed: 0, failed: 0 };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errnoOf(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** 沿 cause 链找真实 errno（`readConfigDocument`/`writeConfigAtomic` 会把原始 errno 包进 SettingsError）。 */
function errnoDeep(err: unknown): string | undefined {
  const settingsCodes = [
    'EINVALID',
    'ECONFLICT',
    'EBACKUP',
    'EWRITE',
    'EBUILD',
    'EAPPLY',
    'ERESTORE',
    'EUNAVAILABLE',
  ];
  let current: unknown = err;
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || typeof current !== 'object') return undefined;
    const code = errnoOf(current);
    if (code !== undefined && !settingsCodes.includes(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 历史条目解析
// ---------------------------------------------------------------------------

const OUTCOMES: readonly RebuildRunOutcome[] = ['ok', 'partial', 'failed'];
const PRUNE_VALUES: ReadonlyArray<RebuildHistoryEntry['prune']> = [
  'done',
  'skipped-failures',
  'skipped-requested',
  null,
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asTotals(value: unknown): RebuildTotals {
  const bag = isPlainObject(value) ? value : {};
  return {
    total: Math.max(0, Math.trunc(asFiniteNumber(bag.total, 0))),
    indexed: Math.max(0, Math.trunc(asFiniteNumber(bag.indexed, 0))),
    skipped: Math.max(0, Math.trunc(asFiniteNumber(bag.skipped, 0))),
    removed: Math.max(0, Math.trunc(asFiniteNumber(bag.removed, 0))),
    failed: Math.max(0, Math.trunc(asFiniteNumber(bag.failed, 0))),
  };
}

function asIsoString(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

/** 单条历史记录：非法返回 undefined（由调用方计数并丢弃）。 */
function parseHistoryEntry(value: unknown): RebuildHistoryEntry | undefined {
  if (!isPlainObject(value)) return undefined;
  const startedAt = asIsoString(value.startedAt);
  const finishedAt = asIsoString(value.finishedAt);
  if (startedAt === undefined || finishedAt === undefined) return undefined;
  const outcome = value.outcome;
  if (typeof outcome !== 'string' || !(OUTCOMES as readonly string[]).includes(outcome)) return undefined;
  const rawSourceId = value.sourceId;
  let sourceId: string | null = null;
  if (typeof rawSourceId === 'string') sourceId = sanitizeSourceId(rawSourceId);
  else if (rawSourceId !== null && rawSourceId !== undefined) return undefined;
  const prune = value.prune;
  if (!PRUNE_VALUES.includes(prune as RebuildHistoryEntry['prune'])) return undefined;
  const errors = Array.isArray(value.errors) ? sanitizeErrors(value.errors) : [];
  return {
    startedAt,
    finishedAt,
    elapsedMs: Math.max(0, Math.trunc(asFiniteNumber(value.elapsedMs, 0))),
    outcome: outcome as RebuildRunOutcome,
    sourceId,
    sourceCount: Math.max(0, Math.trunc(asFiniteNumber(value.sourceCount, 0))),
    totals: asTotals(value.totals),
    prune: prune as RebuildHistoryEntry['prune'],
    prunedDocuments: Math.max(0, Math.trunc(asFiniteNumber(value.prunedDocuments, 0))),
    errors,
  };
}

/** `limit` 钳位：非数字/≤0 → 20；>50 → 50；否则取下整。 */
export function clampHistoryLimit(raw: unknown): number {
  let numeric: number;
  if (typeof raw === 'number') numeric = raw;
  else if (typeof raw === 'string' && raw.trim() !== '') numeric = Number(raw);
  else return REBUILD_HISTORY_VIEW_LIMIT_DEFAULT;
  if (!Number.isFinite(numeric)) return REBUILD_HISTORY_VIEW_LIMIT_DEFAULT;
  const truncated = Math.trunc(numeric);
  if (truncated <= 0) return REBUILD_HISTORY_VIEW_LIMIT_DEFAULT;
  return Math.min(REBUILD_HISTORY_VIEW_LIMIT_MAX, truncated);
}

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------

export function createRebuildMonitor(deps: RebuildMonitorDeps): RebuildMonitor {
  const dir = path.resolve(deps.dataDir);
  const historyPath = path.resolve(deps.historyPath ?? path.join(dir, REBUILD_HISTORY_FILE_NAME));
  if (!isStrictlyInside(dir, historyPath)) {
    throw new SettingsError(
      `重建历史路径越界：${historyPath} 必须位于数据目录 ${dir} 之下。`,
      { code: 'EINVALID', details: { path: historyPath, dataDir: dir } },
    );
  }
  const ops = deps.fs ?? nodeFileOps;
  const timers = deps.timers ?? systemTimers;
  const now = deps.now ?? (() => Date.now());
  const maxEntries = Math.max(1, Math.trunc(deps.maxEntries ?? REBUILD_HISTORY_MAX_ENTRIES));
  const log = deps.log ?? (() => undefined);
  const errorLog = deps.error ?? (() => undefined);

  // —— 内存现场（begin 重置；succeed/fail 后保留到下一次 begin） ——
  let state: RebuildState = 'idle';
  let phase: RebuildPhase = 'idle';
  let ok: boolean | null = null;
  let startedAtMs: number | null = null;
  let finishedAtMs: number | null = null;
  let elapsedMs: number | null = null;
  let sourceId: string | null = null;
  let sourceCount = 0;
  let currentSource: string | null = null;
  let progress: { done: number; total: number; uri: string | null } | null = null;
  let completedTotals: RebuildTotals = zeroTotals();
  let currentTotals = { total: null as number | null, indexed: 0, skipped: 0, failed: 0 };
  let liveErrors: string[] = [];
  /** 上次历史写入失败（best-effort），在 `history().warnings` 里露出。 */
  let lastHistoryError: string | null = null;

  const isoOf = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

  const totalsNow = (): RebuildTotals => ({
    total: completedTotals.total + (currentTotals.total ?? 0),
    indexed: completedTotals.indexed + currentTotals.indexed,
    skipped: completedTotals.skipped + currentTotals.skipped,
    removed: completedTotals.removed,
    failed: completedTotals.failed + currentTotals.failed,
  });

  const resetRun = (input: RebuildBeginInput): void => {
    state = 'running';
    phase = 'starting';
    ok = null;
    startedAtMs = input.startedAtMs;
    finishedAtMs = null;
    elapsedMs = null;
    sourceId = input.sourceId === null ? null : sanitizeSourceId(input.sourceId);
    sourceCount = Math.max(0, Math.trunc(input.sourceCount));
    currentSource = null;
    progress = null;
    completedTotals = zeroTotals();
    currentTotals = { total: null, indexed: 0, skipped: 0, failed: 0 };
    liveErrors = [];
  };

  // —— 历史读（只读、零写） ——

  interface ReadHistoryResult {
    entries: RebuildHistoryEntry[];
    warnings: string[];
    exists: boolean;
  }

  const readHistory = (): ReadHistoryResult => {
    const warnings: string[] = [];
    if (!ops.exists(historyPath)) {
      return { entries: [], warnings, exists: false };
    }
    let doc: ReturnType<typeof readConfigDocument>;
    try {
      doc = readConfigDocument(historyPath, { fs: ops });
    } catch (err) {
      return {
        entries: [],
        warnings: [`历史文件不可读：${errnoDeep(err) ?? 'EUNKNOWN'}（已忽略，重建结果不受影响）`],
        exists: true,
      };
    }
    if (doc.parseError !== undefined) {
      return {
        entries: [],
        warnings: ['历史文件不是合法 JSON，已忽略（重建结果不受影响）'],
        exists: true,
      };
    }
    const bag = doc.raw;
    if (bag.version !== 1 || !Array.isArray(bag.entries)) {
      return {
        entries: [],
        warnings: ['历史文件结构不符合预期（version/entries），已忽略（重建结果不受影响）'],
        exists: true,
      };
    }
    const entries: RebuildHistoryEntry[] = [];
    let skipped = 0;
    for (const item of bag.entries) {
      const parsed = parseHistoryEntry(item);
      if (parsed === undefined) skipped += 1;
      else entries.push(parsed);
    }
    if (skipped > 0) warnings.push(`历史文件里有 ${skipped} 条记录无法解析，已跳过（重建结果不受影响）`);
    // `finishedAt` 降序；文件本身新的在前，排序只是防御（稳定排序保留文件顺序作平手）。
    entries.sort((left, right) => Date.parse(right.finishedAt) - Date.parse(left.finishedAt));
    return { entries, warnings, exists: true };
  };

  // —— 历史写（best-effort，永不抛） ——

  const appendHistory = (entry: RebuildHistoryEntry): void => {
    try {
      const existing = readHistory().entries;
      const next = [entry, ...existing].slice(0, maxEntries);
      writeConfigAtomic(historyPath, serializeConfig({ version: 1, entries: next }), { fs: ops, timers });
      lastHistoryError = null;
    } catch (err) {
      const detail = errnoDeep(err) ?? messageOf(err);
      lastHistoryError = `历史写入失败：${detail}（重建结果不受影响）`;
      try {
        errorLog(`[rebuild] history write failed: ${sanitizeSummary(detail)}`);
      } catch {
        // 日志通道异常也不得影响重建结果。
      }
    }
  };

  const historyEntryOf = (
    finishedAtMsValue: number,
    outcome: RebuildRunOutcome,
    totals: RebuildTotals,
    entryErrors: readonly unknown[],
    prune: RebuildHistoryEntry['prune'],
    prunedDocuments: number,
  ): RebuildHistoryEntry => ({
    startedAt: isoOf(startedAtMs) ?? new Date(0).toISOString(),
    finishedAt: isoOf(finishedAtMsValue) ?? new Date(finishedAtMsValue).toISOString(),
    elapsedMs: Math.max(0, Math.trunc(elapsedMs ?? 0)),
    outcome,
    sourceId,
    sourceCount,
    totals,
    prune,
    prunedDocuments: Math.max(0, Math.trunc(prunedDocuments)),
    errors: sanitizeErrors(entryErrors),
  });

  const status = (): RebuildStatusView => ({
    state,
    phase,
    ok,
    startedAt: isoOf(startedAtMs),
    finishedAt: isoOf(finishedAtMs),
    elapsedMs: state === 'running' && startedAtMs !== null
      ? Math.max(0, now() - startedAtMs)
      : elapsedMs,
    sourceId,
    sourceCount,
    currentSource,
    progress: progress === null ? null : { ...progress },
    totals: totalsNow(),
    errors: [...liveErrors],
  });

  const history = (options: RebuildMonitorHistoryOptions = {}): RebuildHistoryView => {
    const limit = clampHistoryLimit(options.limit);
    const read = readHistory();
    const warnings = [...read.warnings];
    if (lastHistoryError !== null) warnings.push(lastHistoryError);
    return {
      items: read.entries.slice(0, limit),
      total: read.entries.length,
      limit,
      warnings,
      storage: { path: historyPath, maxEntries, exists: read.exists },
    };
  };

  const begin = (input: RebuildBeginInput): RebuildRun => {
    if (state === 'running') {
      // 正常路径不可达（互斥保证）；仍返回惰性 run，避免覆盖现场/写盘。
      try {
        errorLog('[rebuild] begin() 在 running 状态下被调用，已改为惰性 run（不覆盖现场）');
      } catch {
        // ignore
      }
      return lazyRun();
    }
    resetRun(input);
    return activeRun();
  };

  /** 所有方法 no-op（`begin` 重入时使用）。 */
  function lazyRun(): RebuildRun {
    const noop = (): void => undefined;
    return {
      sourceStart: noop,
      progress: noop,
      sourceDone: noop,
      sourceFailed: noop,
      pruning: noop,
      succeed: noop,
      fail: noop,
    };
  }

  /** 守卫：监控回调永不抛（任何异常只写一行日志）。 */
  const guarded = (work: () => void): void => {
    try {
      work();
    } catch (err) {
      try {
        errorLog(`[rebuild] monitor callback failed: ${sanitizeSummary(err)}`);
      } catch {
        // ignore
      }
    }
  };

  function activeRun(): RebuildRun {
    return {
      sourceStart(id: string): void {
        guarded(() => {
          currentSource = sanitizeSourceId(id);
          phase = 'building';
          progress = null;
          currentTotals = { total: null, indexed: 0, skipped: 0, failed: 0 };
        });
      },
      progress(item: RebuildProgress): void {
        guarded(() => {
          if (item === null || typeof item !== 'object') return;
          progress = {
            done: Math.max(0, Math.trunc(asFiniteNumber(item.done, 0))),
            total: Math.max(0, Math.trunc(asFiniteNumber(item.total, 0))),
            uri: typeof item.uri === 'string' ? item.uri : null,
          };
          if (currentTotals.total === null) currentTotals.total = progress.total;
          if (item.skipped === true) currentTotals.skipped += 1;
          if (item.failed === true) currentTotals.failed += 1;
          if (item.skipped !== true && item.failed !== true) currentTotals.indexed += 1;
        });
      },
      sourceDone(outcome: RebuildSourceOutcome): void {
        guarded(() => {
          if (outcome !== null && typeof outcome === 'object') {
            completedTotals = {
              total: completedTotals.total + Math.max(0, Math.trunc(asFiniteNumber(outcome.total, 0))),
              indexed: completedTotals.indexed + Math.max(0, Math.trunc(asFiniteNumber(outcome.indexed, 0))),
              skipped: completedTotals.skipped + Math.max(0, Math.trunc(asFiniteNumber(outcome.skipped, 0))),
              removed: completedTotals.removed + Math.max(0, Math.trunc(asFiniteNumber(outcome.removed, 0))),
              failed: completedTotals.failed + (Array.isArray(outcome.failed) ? outcome.failed.length : 0),
            };
          }
          currentSource = null;
          progress = null;
          currentTotals = { total: null, indexed: 0, skipped: 0, failed: 0 };
        });
      },
      sourceFailed(id: string, error: unknown): void {
        guarded(() => {
          // 组合后再清洗：`sourceId` 前缀也算进 300 字符上限。
          liveErrors.push(sanitizeSummary(`${sanitizeSourceId(id)}: ${sanitizeSummary(error)}`));
          if (liveErrors.length > STATUS_ERROR_MAX) liveErrors = liveErrors.slice(0, STATUS_ERROR_MAX);
          currentSource = null;
          progress = null;
          currentTotals = { total: null, indexed: 0, skipped: 0, failed: 0 };
        });
      },
      pruning(): void {
        guarded(() => {
          phase = 'pruning';
          currentSource = null;
          progress = null;
        });
      },
      succeed(result: RebuildSourcesResult, elapsed: number): void {
        guarded(() => {
          const okValue = result !== null && typeof result === 'object' ? result.ok === true : false;
          state = okValue ? 'succeeded' : 'failed';
          phase = 'finished';
          ok = okValue;
          finishedAtMs = now();
          elapsedMs = Math.max(0, Math.trunc(asFiniteNumber(elapsed, 0)));
          currentSource = null;
          progress = null;
          const resultTotals = result !== null && typeof result === 'object' ? asTotals(result.totals) : totalsNow();
          completedTotals = { ...resultTotals };
          currentTotals = { total: null, indexed: 0, skipped: 0, failed: 0 };
          const rawErrors: unknown[] = result !== null && typeof result === 'object' && Array.isArray(result.errors)
            ? [...result.errors]
            : [];
          if (result !== null && typeof result === 'object' && typeof result.pruneError === 'string') {
            rawErrors.push(result.pruneError);
          }
          if (!okValue && rawErrors.length === 0 && resultTotals.failed > 0) {
            rawErrors.push(`${resultTotals.failed} 篇文档失败（详见重建结果或服务日志）`);
          }
          liveErrors = sanitizeErrors(rawErrors, STATUS_ERROR_MAX);
          appendHistory(historyEntryOf(
            finishedAtMs,
            okValue ? 'ok' : 'partial',
            resultTotals,
            rawErrors,
            result !== null && typeof result === 'object' ? result.prune : null,
            result !== null && typeof result === 'object' ? asFiniteNumber(result.prunedDocuments, 0) : 0,
          ));
        });
      },
      fail(err: unknown, elapsed: number): void {
        guarded(() => {
          state = 'failed';
          phase = 'failed';
          ok = null;
          finishedAtMs = now();
          elapsedMs = Math.max(0, Math.trunc(asFiniteNumber(elapsed, 0)));
          currentSource = null;
          progress = null;
          const summary = sanitizeSummary(err);
          liveErrors = sanitizeErrors([summary], STATUS_ERROR_MAX);
          appendHistory(historyEntryOf(finishedAtMs, 'failed', totalsNow(), [summary], null, 0));
        });
      },
    };
  }

  return { status, history, begin };
}
