import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type HistoryKind = 'dsh' | 'ai';

export interface HistoryItem {
  id: string;
  kind: HistoryKind;
  createdAt: number;
  query: string;
  answer?: string;
  /** 旧 retrieval_log 只保留检索摘要，不代表完整回答。 */
  summary?: string;
  citations?: readonly unknown[];
  sources?: readonly string[];
  latencyMs?: number;
  status?: string;
  threadId?: string;
  sessionId?: string;
  project?: string;
}

export interface HistoryRecordInput {
  kind: HistoryKind;
  query: string;
  createdAt?: number;
  answer?: string;
  summary?: string;
  citations?: readonly unknown[];
  sources?: readonly string[];
  latencyMs?: number;
  status?: string;
  threadId?: string;
  sessionId?: string;
  project?: string;
}

export interface HistoryStore {
  record(input: HistoryRecordInput): HistoryItem;
  migrateRetrievalLogs?(rows: readonly {
    id: number; query: string; resultsJson: string; latencyMs: number; degraded: boolean; createdAt: number;
  }[]): number;
  list(kind?: HistoryKind, limit?: unknown): HistoryItem[];
  cleanup(now?: number): number;
  close?(): void;
}

function limitOf(raw: unknown): number {
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : 100;
  if (!Number.isFinite(value) || value <= 0) return 100;
  return Math.min(500, Math.max(1, Math.floor(value)));
}

function safeText(value: unknown, max = 32_000): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return value.slice(0, max);
}

export function createHistoryStore(dataDir: string, now: () => number = Date.now): HistoryStore {
  const file = path.join(dataDir, 'history.json');
  let items: HistoryItem[] = [];
  const read = (): void => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(parsed)) {
        items = parsed.filter((item): item is HistoryItem => {
          if (!item || typeof item !== 'object') return false;
          const value = item as Partial<HistoryItem>;
          return typeof value.id === 'string' && (value.kind === 'dsh' || value.kind === 'ai')
            && typeof value.createdAt === 'number' && typeof value.query === 'string';
        });
      }
    } catch {
      items = [];
    }
  };
  const persist = (): void => {
    mkdirSync(dataDir, { recursive: true });
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temporary, JSON.stringify(items), 'utf8');
    renameSync(temporary, file);
  };
  read();
  const cleanup = (at = now()): number => {
    const before = items.length;
    const cutoff = at - HISTORY_RETENTION_MS;
    items = items.filter(item => item.createdAt >= cutoff);
    if (items.length !== before) persist();
    return before - items.length;
  };
  cleanup();
  const timer = setInterval(() => { try { cleanup(); } catch { /* maintenance is best effort */ } }, 24 * 60 * 60 * 1000);
  timer.unref?.();
  return {
    record(input) {
      cleanup();
      const item: HistoryItem = {
        id: `${input.kind}-${now()}-${Math.random().toString(36).slice(2, 10)}`,
        kind: input.kind,
        createdAt: input.createdAt ?? now(),
        query: safeText(input.query, 8_000) ?? '',
        ...(safeText(input.answer) === undefined ? {} : { answer: safeText(input.answer) }),
        ...(safeText(input.summary, 16_000) === undefined ? {} : { summary: safeText(input.summary, 16_000) }),
        ...(input.citations === undefined ? {} : { citations: input.citations.slice(0, 100) }),
        ...(input.sources === undefined ? {} : { sources: input.sources.slice(0, 100) }),
        ...(input.latencyMs === undefined ? {} : { latencyMs: Math.max(0, Math.round(input.latencyMs)) }),
        ...(safeText(input.status, 100) === undefined ? {} : { status: safeText(input.status, 100) }),
        ...(safeText(input.threadId, 128) === undefined ? {} : { threadId: safeText(input.threadId, 128) }),
        ...(safeText(input.sessionId, 128) === undefined ? {} : { sessionId: safeText(input.sessionId, 128) }),
        ...(safeText(input.project, 256) === undefined ? {} : { project: safeText(input.project, 256) }),
      };
      items.push(item);
      persist();
      return item;
    },
    migrateRetrievalLogs(rows) {
      cleanup();
      let added = 0;
      for (const row of rows) {
        const id = `legacy-retrieval-${row.id}`;
        if (items.some(item => item.id === id)) continue;
        let summary = row.resultsJson;
        try {
          const parsed: unknown = JSON.parse(row.resultsJson);
          summary = JSON.stringify(Array.isArray(parsed) ? parsed.slice(0, 20) : parsed);
        } catch { /* preserve a bounded raw summary */ }
        items.push({
          id, kind: 'ai', createdAt: row.createdAt, query: safeText(row.query, 8_000) ?? '',
          summary: summary.slice(0, 16_000), latencyMs: Math.max(0, Math.round(row.latencyMs)),
          status: row.degraded ? 'retrieval-only-degraded' : 'retrieval-only',
        });
        added += 1;
      }
      if (added) persist();
      return added;
    },
    list(kind, limit) {
      // GET /api/sessions 是只读接口。过期行由启动清理、每日维护和写入路径清理，
      // 读取时只在内存中过滤，避免页面加载改变 history.json。
      const cutoff = now() - HISTORY_RETENTION_MS;
      const selected = (kind === undefined ? items : items.filter(item => item.kind === kind))
        .filter(item => item.createdAt >= cutoff);
      return selected.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, limitOf(limit));
    },
    cleanup,
    close() { clearInterval(timer); },
  };
}
