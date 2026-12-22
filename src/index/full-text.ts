import { DatabaseSync } from 'node:sqlite';
import { currentVersion, sectionId } from '../kb/pointer.js';
import type { LocalSection } from '../types.js';
import { FTS_TOKENIZER, indexTerms, matchExpression } from './fts-terms.js';

interface Row {
  uri: string;
  ord: number;
  content_hash: string;
  fetched_at: number;
  heading: string;
  text: string;
}

/**
 * 只在实验请求首次访问时派生。每个 source + origin 独立统计词频，
 * 无需给 v3 库加表、触发器或迁移。写出错时调用方丢弃整份派生缓存。
 */
export class FullTextIndex {
  private readonly cache = new DatabaseSync(':memory:');
  private readonly dirty = new Set<string>();
  private version?: number;

  constructor(readonly sourceId: string, readonly origin: string) {
    try {
      this.cache.exec(`
        PRAGMA temp_store=MEMORY;
        CREATE TABLE pointers(uri TEXT, section_id TEXT, fetched_at INTEGER);
        CREATE INDEX by_uri ON pointers(uri);
        CREATE VIRTUAL TABLE ft USING fts5(words, tokenize=${FTS_TOKENIZER});
      `);
    } catch (error) {
      this.cache.close();
      throw error;
    }
  }

  invalidate(uri: string): void {
    this.dirty.add(uri);
  }

  close(): void {
    this.cache.close();
  }

  /** 在主库同一读事务内同步和查询，外部连接写入通过 data_version 检测。 */
  search(db: DatabaseSync, query: string, limit: number, maxAgeMs: number): LocalSection[] {
    const match = matchExpression(query);
    if (!match) return [];
    const version = Number(db.prepare('PRAGMA data_version').get()!.data_version);
    if (version !== this.version || this.dirty.size > 0) {
      this.refresh(db, version !== this.version);
      this.version = version;
      this.dirty.clear();
    }
    const now = Date.now();
    return this.cache.prepare(`
      SELECT p.uri, p.section_id AS sectionId, p.fetched_at AS fetchedAt
      FROM ft JOIN pointers p ON p.rowid=ft.rowid
      WHERE ft MATCH ? AND p.fetched_at BETWEEN ? AND ?
      ORDER BY rank, p.uri, p.section_id LIMIT ?
    `).all(match, now - maxAgeMs, now, limit) as unknown as LocalSection[];
  }

  private refresh(db: DatabaseSync, full: boolean): void {
    const rows = db.prepare(`
      SELECT s.uri, s.ord, s.heading, s.text, d.content_hash, d.fetched_at
      FROM sections s JOIN documents d USING(source_id,uri)
      WHERE s.source_id=? AND d.origin=?${full ? '' : ' AND s.uri=?'}
    `);
    const insert = this.cache.prepare('INSERT INTO pointers VALUES(?,?,?)');
    const index = this.cache.prepare('INSERT INTO ft(rowid,words) VALUES(?,?)');
    const append = (items: Iterable<unknown>) => {
      for (const { uri, ord, content_hash, fetched_at, heading, text } of items as Iterable<Row>) {
        if (!currentVersion(content_hash)) continue;
        const id = sectionId(this.sourceId, this.origin, content_hash, ord);
        const { lastInsertRowid } = insert.run(uri, id, fetched_at);
        index.run(lastInsertRowid, indexTerms(heading + '\n' + text).join(' '));
      }
    };

    this.cache.exec('BEGIN');
    try {
      if (full) {
        this.cache.exec('DELETE FROM ft; DELETE FROM pointers;');
        append(rows.iterate(this.sourceId, this.origin));
      } else {
        const dropTerms = this.cache.prepare('DELETE FROM ft WHERE rowid IN (SELECT rowid FROM pointers WHERE uri=?)');
        const dropPointers = this.cache.prepare('DELETE FROM pointers WHERE uri=?');
        for (const uri of this.dirty) {
          dropTerms.run(uri);
          dropPointers.run(uri);
          append(rows.iterate(this.sourceId, this.origin, uri));
        }
      }
      this.cache.exec('COMMIT');
    } catch (error) {
      this.cache.exec('ROLLBACK');
      throw error;
    }
  }
}
