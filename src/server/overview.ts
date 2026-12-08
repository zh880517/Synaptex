/**
 * 管理页「服务状态」的数据装配（T5 §1.7）：`GET /api/settings/overview` 的唯一实现。
 *
 * 设计取舍：
 * - **默认不探测网络**（Q4）：纯本地只读（门面 view + index 统计），打开管理页不会因 OpenViking
 *   宕机卡 5–10s；只有 `?probe=1` 才借 `sources.test()` 真实探测一次。
 * - `openviking` / `index` 两段都来自 `sources.view()`（T4 已做脱敏、孤儿行与告警），本层不再拼一份。
 * - `stats` 段对索引库只读调用做 try/catch 兜底：库被其它进程锁住时退化为稳定零值，不让整页 500。
 * - `paths` 是**展示用**绝对路径（与落盘约定同源）：index.db 名字与 `src/service/index-store.ts`
 *   的 `indexPath()` 一致；dsh profile 目录 import T3 的 `RUNTIME_PROFILE_DIR_NAME`（唯一事实源）；
 *   `logs` 在 HEAD 无单一常量（spec §8 规定 `<dataDir>/logs/tray.log`），本文件定义并在 §17.6
 *   注明「T8 必须复用同一常量/路径」。这里不 import `src/service/index-store.ts`，避免 HTTP 层
 *   把 `node:sqlite` 句柄拖进每个 server。
 */
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { FeedbackCounts, RetrievalStats } from '../index/store.js';
import type { KeySource } from '../settings/llm-key.js';
import type { SourcesIndexEntry } from '../settings/sources.js';
import type { FieldError } from '../settings/types.js';
import { CONFIG_FILE_NAME } from '../settings/config-store.js';
import { RUNTIME_PROFILE_DIR_NAME } from '../settings/llm-profile.js';
import { formatServiceUrl } from '../service/endpoint.js';
import type { HttpConsoleDeps } from './console-types.js';
import { requestOrigin } from './csrf.js';
import type { HttpServerOptions } from './types.js';

/** `<dataDir>/index.db`（与 `src/service/index-store.ts` 的 `indexPath()` 同源）。 */
const INDEX_FILE_NAME = 'index.db';
/** `<dataDir>/logs/`（HEAD 无事实源；T8 托盘必须复用同一常量/路径）。 */
const LOGS_DIR_NAME = 'logs';

/** `GET /api/sessions` 的固定文案（Phase 3 才有数据源）。 */
export const SESSIONS_REASON = 'coming in Phase 3';
/** 托盘状态不可从服务侧探测（Q7：不假装有数据）。 */
export const TRAY_REASON = '托盘宿主为独立进程，服务侧不可探测（T8 后如需真实状态再扩展）';

/** `?probe=1` 探测异常时的固定文案（F5：不回显 `err.message`，详情只进服务日志）。 */
export const PROBE_FAILED_MESSAGE = '探测失败（详情见服务日志）';

export interface SettingsOverview {
  version: string;
  uptimeMs: number;
  server: { host: string; port: number; url: string };
  dataDir: string;
  paths: { config: string; index: string; dshProfile: string; logs: string };
  config: { digest: string; valid: boolean; invalid: readonly FieldError[] };
  llm: {
    model: string;
    baseUrl: string;
    reasoningEffort: string;
    keyConfigured: boolean;
    keySource: KeySource;
    /** `/api/answer` 是否可用（= HTTP 快照里是否挂了 answer）。 */
    answerAvailable: boolean;
    availableReasoningEfforts: readonly string[];
    availableReasoningEffortsSource: 'catalog' | 'fallback';
  };
  openviking: {
    mode: 'single' | 'multi';
    baseUrl: string;
    kbUri: string;
    project: string;
    sourceCount: number;
    enabledCount: number;
    defaultProject?: string;
    warnings: readonly string[];
    /** 仅 `?probe=1` 时出现（借 `sources.test()`）。 */
    connectivity?: {
      ok: boolean;
      latencyMs: number;
      kbReachable: boolean;
      error?: string;
    };
  };
  index: {
    built: boolean;
    documents: number;
    sections: number;
    bySource: readonly SourcesIndexEntry[];
  };
  stats: {
    retrieval: { count: number; degraded: number; p50: number | null; p95: number | null };
    feedback: { count: number; negative: number; withQuery: number };
  };
  sessions: { supported: false; reason: string };
  tray: { supported: false; reason: string };
}

export interface BuildOverviewInput {
  deps: HttpConsoleDeps;
  /** 取 index / answer（复用既有快照字段，不新增依赖）。 */
  options: HttpServerOptions;
  /** 取 socket.localAddress/localPort（server.port 必须是实际监听端口）。 */
  req: IncomingMessage;
}

/** `/api/stats` 的稳定零值形状（无索引 / 索引未实现统计方法时）——与旧 router 同源。 */
export function emptyRetrievalStats(): RetrievalStats {
  return { count: 0, degraded: 0, p50: null, p95: null, byProject: [], byScopes: [] };
}

export function emptyFeedbackCounts(): FeedbackCounts {
  return { count: 0, negative: 0, withQuery: 0 };
}

let cachedVersion: string | undefined;

/** 读仓库根 `package.json` 的 version；失败 → `'unknown'`；模块级缓存。 */
export function packageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  let version = 'unknown';
  try {
    const raw = readFileSync(new URL('../../../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version !== '') version = parsed.version;
  } catch {
    version = 'unknown';
  }
  cachedVersion = version;
  return version;
}

/** `stats` 段：索引读失败（如 SQLITE_BUSY）时退化为零值，不让整页 500。 */
function collectStats(options: HttpServerOptions): SettingsOverview['stats'] {
  let retrieval: RetrievalStats = emptyRetrievalStats();
  let feedback: FeedbackCounts = emptyFeedbackCounts();
  try {
    if (options.index?.retrievalStats !== undefined) retrieval = options.index.retrievalStats();
  } catch {
    retrieval = emptyRetrievalStats();
  }
  try {
    if (options.index?.feedbackCounts !== undefined) feedback = options.index.feedbackCounts();
  } catch {
    feedback = emptyFeedbackCounts();
  }
  return {
    retrieval: {
      count: retrieval.count,
      degraded: retrieval.degraded,
      p50: retrieval.p50,
      p95: retrieval.p95,
    },
    feedback: {
      count: feedback.count,
      negative: feedback.negative,
      withQuery: feedback.withQuery,
    },
  };
}

/** `?probe=1` 的连通性探测：失败只落在 `connectivity.ok=false`，**不影响** 200。 */
async function probeConnectivity(
  deps: HttpConsoleDeps,
  view: ReturnType<HttpConsoleDeps['sources']['view']>,
): Promise<NonNullable<SettingsOverview['openviking']['connectivity']>> {
  try {
    const enabled = view.sources.find((source) => source.enabled);
    const result = enabled === undefined
      ? await deps.sources.test({
        source: { baseUrl: view.openviking.baseUrl, kbUri: view.openviking.kbUri },
      })
      : await deps.sources.test({ sourceId: enabled.id });
    return {
      ok: result.ok,
      latencyMs: result.latencyMs,
      kbReachable: result.kbReachable,
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  } catch (err) {
    // F5：异常路径不把 err.message 回显给页面（可能含绝对路径/内部细节）；
    // 详情只进服务日志（deps.log 由 startService 注入 info）。
    try {
      deps.log?.(`[synaptex] overview probe failed: ${err instanceof Error ? err.message : String(err)}`);
    } catch {
      // 日志通道异常不得影响响应。
    }
    return {
      ok: false,
      latencyMs: 0,
      kbReachable: false,
      error: PROBE_FAILED_MESSAGE,
    };
  }
}

/** 纯函数（除只读门面调用外无副作用）；默认不探测网络。 */
export async function buildSettingsOverview(input: BuildOverviewInput): Promise<SettingsOverview> {
  const { deps, options, req } = input;
  const snapshot = deps.settings.snapshot();
  const view = deps.sources.view();
  const llm = deps.llm.view();
  const origin = requestOrigin(req);
  const host = origin?.host ?? options.config.server.host;
  const port = origin?.port ?? options.config.server.port;
  const enabledSources = view.sources.filter((source) => source.enabled);
  const probe = new URL(req.url ?? '/', 'http://localhost').searchParams.get('probe') === '1';

  const overview: SettingsOverview = {
    version: packageVersion(),
    uptimeMs: Math.max(0, Date.now() - deps.startedAt),
    server: { host, port, url: origin?.url ?? formatServiceUrl(host, port) },
    dataDir: deps.dataDir,
    paths: {
      config: path.join(deps.dataDir, CONFIG_FILE_NAME),
      index: path.join(deps.dataDir, INDEX_FILE_NAME),
      dshProfile: path.join(deps.dataDir, RUNTIME_PROFILE_DIR_NAME),
      logs: path.join(deps.dataDir, LOGS_DIR_NAME),
    },
    config: {
      digest: snapshot.digest,
      valid: snapshot.invalid.length === 0,
      invalid: snapshot.invalid,
    },
    llm: {
      model: llm.model,
      baseUrl: llm.baseUrl,
      reasoningEffort: llm.reasoningEffort,
      keyConfigured: llm.keyConfigured,
      keySource: llm.keySource,
      answerAvailable: options.answer !== undefined,
      availableReasoningEfforts: llm.availableReasoningEfforts,
      availableReasoningEffortsSource: llm.availableReasoningEffortsSource,
    },
    openviking: {
      mode: view.mode,
      baseUrl: view.openviking.baseUrl,
      kbUri: view.openviking.kbUri,
      project: view.openviking.project,
      sourceCount: view.sources.length,
      enabledCount: enabledSources.length,
      ...(view.defaultProject === undefined ? {} : { defaultProject: view.defaultProject }),
      warnings: view.warnings,
    },
    index: {
      built: view.index.built,
      documents: view.index.total.documents,
      sections: view.index.total.sections,
      bySource: view.index.bySource,
    },
    stats: collectStats(options),
    sessions: { supported: false, reason: SESSIONS_REASON },
    tray: { supported: false, reason: TRAY_REASON },
  };

  if (probe) overview.openviking.connectivity = await probeConnectivity(deps, view);
  return overview;
}
