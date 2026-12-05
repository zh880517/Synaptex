import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { KbSection, SearchContext, SectionStore } from '../types.js';

/** 最新 schema 版本，记录在 PRAGMA user_version；v2 = 多 source（documents.source_id/project）。 */
const SCHEMA_VERSION = 2;

export interface DocumentRecord {
  contentHash: string;
  content: string;
  modTime: string | null;
  size: number;
  sourceId: string;
  project: string;
}

export interface SourceCount {
  sourceId: string;
  documents: number;
  sections: number;
}

/**
 * SQLite 章节索引（node:sqlite，同步 API）。
 *
 * 只做本地派生索引：文档正文 + 章节；检索候选仍由 OpenViking find 提供。
 * 写入按文档单事务；读路径只查 sections，供 Gateway 的 sectionResolver 使用。
 * v2 起 documents 带 source_id/project：单 index.db 支持多 KB source，旧库启动时事务内补列。
 */
export class IndexStore implements SectionStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      // 新库直接按 v2 schema 建表；旧库 CREATE IF NOT EXISTS 不动已有表，随后 migrate 补列。
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS documents (
          uri TEXT PRIMARY KEY,
          content_hash TEXT NOT NULL,
          mod_time TEXT,
          size INTEGER NOT NULL DEFAULT 0,
          content TEXT NOT NULL,
          fetched_at INTEGER NOT NULL,
          source_id TEXT NOT NULL DEFAULT 'default',
          project TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS sections (
          uri TEXT NOT NULL REFERENCES documents(uri) ON DELETE CASCADE,
          ord INTEGER NOT NULL,
          heading TEXT NOT NULL,
          level INTEGER NOT NULL,
          text TEXT NOT NULL,
          PRIMARY KEY (uri, ord)
        );
        CREATE INDEX IF NOT EXISTS idx_sections_uri ON sections(uri);
        CREATE TABLE IF NOT EXISTS retrieval_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          query TEXT NOT NULL,
          results_json TEXT NOT NULL,
          latency_ms INTEGER NOT NULL,
          degraded INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          project TEXT,
          scopes_json TEXT
        );
        CREATE TABLE IF NOT EXISTS feedback (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          query_id INTEGER,
          used_json TEXT NOT NULL,
          negative INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
      `);
      this.migrate();
    } catch (error) {
      // 建表/迁移失败 fail fast：先关句柄再抛，避免构造失败泄漏连接。
      try { this.db.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  /** 事务内幂等迁移：table_info 补列 + source 索引 + user_version。 */
  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    const version = Number(row?.user_version ?? 0);
    this.transaction(() => {
      this.ensureColumn('documents', 'source_id', "TEXT NOT NULL DEFAULT 'default'");
      this.ensureColumn('documents', 'project', "TEXT NOT NULL DEFAULT ''");
      this.ensureColumn('retrieval_log', 'project', 'TEXT');
      this.ensureColumn('retrieval_log', 'scopes_json', 'TEXT');
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_documents_source ON documents(source_id)');
      if (version < SCHEMA_VERSION) this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((item) => item.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  getSections(uri: string): KbSection[] | null {
    const rows = this.db.prepare(
      'SELECT uri, heading, level, text FROM sections WHERE uri = ? ORDER BY ord',
    ).all(uri) as Array<{ uri: string; heading: string; level: number; text: string }>;
    if (rows.length === 0) return null;
    return rows.map((row) => ({
      uri: row.uri,
      heading: row.heading,
      level: Number(row.level),
      text: row.text,
    }));
  }

  /** 全量 section 列表（KB 提纯 staging 用）。 */
  listSections(limit?: number): KbSection[] {
    const sql = 'SELECT uri, heading, level, text FROM sections ORDER BY uri, ord';
    const rows = (limit === undefined
      ? this.db.prepare(sql).all()
      : this.db.prepare(`${sql} LIMIT ?`).all(Math.max(0, Math.floor(limit)))) as Array<{
        uri: string;
        heading: string;
        level: number;
        text: string;
      }>;
    return rows.map((row) => ({
      uri: row.uri,
      heading: row.heading,
      level: Number(row.level),
      text: row.text,
    }));
  }

  getDocument(uri: string): DocumentRecord | null {
    const row = this.db.prepare(
      'SELECT content_hash, content, mod_time, size, source_id, project FROM documents WHERE uri = ?',
    ).get(uri) as {
      content_hash: string;
      content: string;
      mod_time: string | null;
      size: number;
      source_id: string;
      project: string;
    } | undefined;
    if (!row) return null;
    return {
      contentHash: row.content_hash,
      content: row.content,
      modTime: row.mod_time,
      size: Number(row.size),
      sourceId: row.source_id,
      project: row.project,
    };
  }

  upsertDocument(
    uri: string,
    contentHash: string,
    modTime: string | null,
    size: number,
    content: string,
    sections: readonly KbSection[],
    sourceId = 'default',
    project = '',
  ): void {
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO documents(uri, content_hash, mod_time, size, content, fetched_at, source_id, project)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(uri) DO UPDATE SET
          content_hash = excluded.content_hash,
          mod_time = excluded.mod_time,
          size = excluded.size,
          content = excluded.content,
          fetched_at = excluded.fetched_at,
          source_id = excluded.source_id,
          project = excluded.project
      `).run(uri, contentHash, modTime, size, content, Date.now(), sourceId, project);
      this.db.prepare('DELETE FROM sections WHERE uri = ?').run(uri);
      const insert = this.db.prepare(
        'INSERT INTO sections(uri, ord, heading, level, text) VALUES(?, ?, ?, ?, ?)',
      );
      sections.forEach((section, index) => {
        insert.run(uri, index, section.heading, section.level, section.text);
      });
    });
  }

  /**
   * 只改归属（source/project），不重读正文；index 增量 skip 时用于接管旧行归属。
   * 返回是否命中该文档。
   */
  touchOwnership(uri: string, sourceId = 'default', project = ''): boolean {
    const info = this.db.prepare(
      'UPDATE documents SET source_id = ?, project = ? WHERE uri = ?',
    ).run(sourceId, project, uri);
    return Number(info.changes) > 0;
  }

  listDocumentUris(sourceId?: string): string[] {
    const rows = (sourceId === undefined
      ? this.db.prepare('SELECT uri FROM documents ORDER BY uri').all()
      : this.db.prepare('SELECT uri FROM documents WHERE source_id = ? ORDER BY uri').all(sourceId)) as Array<{
        uri: string;
      }>;
    return rows.map((row) => row.uri);
  }

  /** 删除清单中已不存在的文档；给了 sourceId 时只删本 source（sections 级联）。 */
  deleteMissing(present: ReadonlySet<string>, sourceId?: string): number {
    const all = this.listDocumentUris(sourceId);
    let removed = 0;
    this.transaction(() => {
      const del = this.db.prepare('DELETE FROM documents WHERE uri = ?');
      for (const uri of all) {
        if (present.has(uri)) continue;
        del.run(uri);
        removed += 1;
      }
    });
    return removed;
  }

  /** 删除不在配置中的 source 的全部文档；全部 source 成功索引后才可调用。 */
  deleteSourcesNotIn(sourceIds: readonly string[]): number {
    // 配置校验保证至少 1 个 source；空列表视为调用方 bug，直接 no-op 防误清空。
    if (sourceIds.length === 0) return 0;
    const placeholders = sourceIds.map(() => '?').join(', ');
    let removed = 0;
    this.transaction(() => {
      const info = this.db.prepare(
        `DELETE FROM documents WHERE source_id NOT IN (${placeholders})`,
      ).run(...sourceIds);
      removed = Number(info.changes);
    });
    return removed;
  }

  counts(): { documents: number; sections: number } {
    const docs = this.db.prepare('SELECT count(*) AS n FROM documents').get() as { n: number };
    const sections = this.db.prepare('SELECT count(*) AS n FROM sections').get() as { n: number };
    return { documents: Number(docs.n), sections: Number(sections.n) };
  }

  /** 各 source 的文档/章节计数（/api/index/status 多 source 展示用）。 */
  countsBySource(): SourceCount[] {
    const rows = this.db.prepare(`
      SELECT d.source_id AS source_id,
             count(DISTINCT d.uri) AS documents,
             count(s.uri) AS sections
      FROM documents d
      LEFT JOIN sections s ON s.uri = d.uri
      GROUP BY d.source_id
      ORDER BY d.source_id
    `).all() as Array<{ source_id: string; documents: number; sections: number }>;
    return rows.map((row) => ({
      sourceId: row.source_id,
      documents: Number(row.documents),
      sections: Number(row.sections),
    }));
  }

  /** 写检索日志；context 缺省时 project/scopes_json 为 NULL（旧调用兼容）。 */
  logRetrieval(
    query: string,
    resultsJson: string,
    latencyMs: number,
    degraded: boolean,
    context?: SearchContext,
  ): number {
    const project = context?.project ?? null;
    const scopesJson = context?.scopes && context.scopes.length > 0
      ? JSON.stringify(context.scopes)
      : null;
    const info = this.db.prepare(
      'INSERT INTO retrieval_log(query, results_json, latency_ms, degraded, created_at, project, scopes_json) VALUES(?, ?, ?, ?, ?, ?, ?)',
    ).run(query, resultsJson, latencyMs, degraded ? 1 : 0, Date.now(), project, scopesJson);
    return Number(info.lastInsertRowid);
  }

  logFeedback(queryId: number | null, usedIds: readonly string[], negative: boolean): void {
    this.db.prepare(
      'INSERT INTO feedback(query_id, used_json, negative, created_at) VALUES(?, ?, ?, ?)',
    ).run(queryId, JSON.stringify(usedIds), negative ? 1 : 0, Date.now());
  }

  close(): void {
    this.db.close();
  }

  private transaction(fn: () => void): void {
    this.db.exec('BEGIN');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }
}
