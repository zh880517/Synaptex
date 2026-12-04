import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { KbSection, SectionStore } from '../types.js';

/**
 * SQLite 章节索引（node:sqlite，同步 API）。
 *
 * 只做本地派生索引：文档正文 + 章节；检索候选仍由 OpenViking find 提供。
 * 写入按文档单事务；读路径只查 sections，供 Gateway 的 sectionResolver 使用。
 */
export class IndexStore implements SectionStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        uri TEXT PRIMARY KEY,
        content_hash TEXT NOT NULL,
        mod_time TEXT,
        size INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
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
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        query_id INTEGER,
        used_json TEXT NOT NULL,
        negative INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `);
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

  getDocument(uri: string): { contentHash: string; content: string; modTime: string | null; size: number } | null {
    const row = this.db.prepare(
      'SELECT content_hash, content, mod_time, size FROM documents WHERE uri = ?',
    ).get(uri) as { content_hash: string; content: string; mod_time: string | null; size: number } | undefined;
    if (!row) return null;
    return { contentHash: row.content_hash, content: row.content, modTime: row.mod_time, size: Number(row.size) };
  }

  upsertDocument(
    uri: string,
    contentHash: string,
    modTime: string | null,
    size: number,
    content: string,
    sections: readonly KbSection[],
  ): void {
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO documents(uri, content_hash, mod_time, size, content, fetched_at)
        VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(uri) DO UPDATE SET
          content_hash = excluded.content_hash,
          mod_time = excluded.mod_time,
          size = excluded.size,
          content = excluded.content,
          fetched_at = excluded.fetched_at
      `).run(uri, contentHash, modTime, size, content, Date.now());
      this.db.prepare('DELETE FROM sections WHERE uri = ?').run(uri);
      const insert = this.db.prepare(
        'INSERT INTO sections(uri, ord, heading, level, text) VALUES(?, ?, ?, ?, ?)',
      );
      sections.forEach((section, index) => {
        insert.run(uri, index, section.heading, section.level, section.text);
      });
    });
  }

  listDocumentUris(): string[] {
    const rows = this.db.prepare('SELECT uri FROM documents ORDER BY uri').all() as Array<{ uri: string }>;
    return rows.map((row) => row.uri);
  }

  /** 删除清单中已不存在的文档（sections 级联）。 */
  deleteMissing(present: ReadonlySet<string>): number {
    const all = this.listDocumentUris();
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

  counts(): { documents: number; sections: number } {
    const docs = this.db.prepare('SELECT count(*) AS n FROM documents').get() as { n: number };
    const sections = this.db.prepare('SELECT count(*) AS n FROM sections').get() as { n: number };
    return { documents: Number(docs.n), sections: Number(sections.n) };
  }

  logRetrieval(query: string, resultsJson: string, latencyMs: number, degraded: boolean): number {
    const info = this.db.prepare(
      'INSERT INTO retrieval_log(query, results_json, latency_ms, degraded, created_at) VALUES(?, ?, ?, ?, ?)',
    ).run(query, resultsJson, latencyMs, degraded ? 1 : 0, Date.now());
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
