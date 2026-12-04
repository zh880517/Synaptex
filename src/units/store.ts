import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { UnitRecord, UnitStatus } from './types.js';

/**
 * Engram 单元 staging 库（SQLite）。
 *
 * M0.2 只写 draft；active/rejected 走人工/后续合并流程。
 * 唯一键为 (source_uri, source_heading)，同 section 重跑按 source_hash 幂等。
 */
export class UnitStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS units (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        scope TEXT NOT NULL,
        type TEXT NOT NULL,
        trigger_when TEXT NOT NULL,
        anchors_json TEXT NOT NULL,
        spike_summary TEXT NOT NULL,
        detail TEXT NOT NULL,
        verification_state TEXT NOT NULL,
        source_uri TEXT NOT NULL,
        source_heading TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        extractor TEXT NOT NULL DEFAULT 'rule',
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(source_uri, source_heading)
      );
      CREATE INDEX IF NOT EXISTS idx_units_status ON units(status);
    `);
    // 兼容 M0.2 早期数据库（无 extractor 列）。
    const columns = this.db.prepare('PRAGMA table_info(units)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'extractor')) {
      this.db.exec("ALTER TABLE units ADD COLUMN extractor TEXT NOT NULL DEFAULT 'rule'");
    }
  }

  getBySource(uri: string, heading: string): UnitRecord | null {
    const row = this.db.prepare(
      'SELECT * FROM units WHERE source_uri = ? AND source_heading = ?',
    ).get(uri, heading) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : null;
  }

  upsertDraft(record: UnitRecord): void {
    this.db.prepare(`
      INSERT INTO units(
        id, project, scope, type, trigger_when, anchors_json, spike_summary, detail,
        verification_state, source_uri, source_heading, source_hash, extractor, status, created_at, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_uri, source_heading) DO UPDATE SET
        project = excluded.project,
        scope = excluded.scope,
        type = excluded.type,
        trigger_when = excluded.trigger_when,
        anchors_json = excluded.anchors_json,
        spike_summary = excluded.spike_summary,
        detail = excluded.detail,
        verification_state = excluded.verification_state,
        source_hash = excluded.source_hash,
        extractor = excluded.extractor,
        status = CASE WHEN units.status = 'rejected' THEN 'rejected' ELSE 'draft' END,
        updated_at = excluded.updated_at
    `).run(
      record.id,
      record.project,
      record.scope,
      record.type,
      record.triggerWhen,
      JSON.stringify(record.anchors),
      record.spikeSummary,
      record.detail,
      record.verificationState,
      record.source.uri,
      record.source.heading,
      record.sourceHash,
      record.extractor,
      record.status,
      record.createdAt,
      record.updatedAt,
    );
  }

  list(status?: UnitStatus, limit = 50): UnitRecord[] {
    const rows = (status
      ? this.db.prepare('SELECT * FROM units WHERE status = ? ORDER BY updated_at DESC LIMIT ?').all(status, limit)
      : this.db.prepare('SELECT * FROM units ORDER BY updated_at DESC LIMIT ?').all(limit)) as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  }

  /** 检索重排信号：全部 active units。 */
  listActive(): UnitRecord[] {
    return this.list('active', 10_000);
  }

  setStatus(id: string, status: UnitStatus): boolean {
    const info = this.db.prepare('UPDATE units SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, Date.now(), id);
    return Number(info.changes) > 0;
  }

  counts(): Record<UnitStatus, number> {
    const rows = this.db.prepare('SELECT status, count(*) AS n FROM units GROUP BY status').all() as Array<{
      status: UnitStatus;
      n: number;
    }>;
    const counts: Record<UnitStatus, number> = { draft: 0, active: 0, rejected: 0 };
    for (const row of rows) counts[row.status] = Number(row.n);
    return counts;
  }

  close(): void {
    this.db.close();
  }
}

function rowToRecord(row: Record<string, unknown>): UnitRecord {
  return {
    id: String(row.id),
    project: String(row.project),
    scope: row.scope === 'global' ? 'global' : 'project',
    type: row.type === 'rule' || row.type === 'skill' ? row.type : 'fact',
    triggerWhen: String(row.trigger_when),
    anchors: JSON.parse(String(row.anchors_json)) as UnitRecord['anchors'],
    spikeSummary: String(row.spike_summary),
    detail: String(row.detail),
    verificationState: 'unverified',
    source: { uri: String(row.source_uri), heading: String(row.source_heading) },
    sourceHash: String(row.source_hash),
    extractor: String(row.extractor ?? 'rule'),
    status: row.status === 'active' || row.status === 'rejected' ? row.status : 'draft',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
