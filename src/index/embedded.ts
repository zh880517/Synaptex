import type { DatabaseSync } from 'node:sqlite';
import { currentVersion, sectionId } from '../kb/pointer.js';
import { FTS_TOKENIZER, indexTerms, matchExpression } from './fts-terms.js';
import { DEFAULT_EMBEDDING } from '../config.js';
import { vectorIdentity } from '../kb/embeddings.js';
import type { EmbeddingConfig } from '../types.js';

const WINDOW = 768;
const STRIDE = 640;
const TOP = 50;

interface Ref { rowid: number; uri: string; sectionId: string }
interface Pending { rowid: number; chunk: number; sectionId: string }
interface Hit { uri: string; sectionId: string; score: number; similarity?: number }
interface DenseSection extends Ref { parts: Float32Array[] }
interface Replacement { uri: string; title: string; vectors: Map<string, Uint8Array> }

function checkVector(v: Float32Array, dimensions: number): void {
  if (!(v instanceof Float32Array) || v.length !== dimensions || !v.every(Number.isFinite)) {
    throw new Error('需要 ' + dimensions + ' 维有限 Float32 向量');
  }
}

function fileName(uri: string): string {
  const file = uri.replace(/^markdown:\/\/[^/]+\//, '');
  try { return decodeURIComponent(file); } catch { return file; }
}

function documentTitle(content: string): string {
  return content.match(/^# (.+)$/m)?.[1] ?? '';
}

// 复用与推理走同一个输入生成器，标题、文件名或重叠窗口变化均不会误用旧向量。
function modelInput(uri: string, title: string, heading: string, body: string) {
  const prefix = [fileName(uri).split('/').pop(), title, heading].join(' ').slice(0, 240);
  return (chunk: number) => prefix + '\n' + body.slice(chunk * STRIDE, chunk * STRIDE + WINDOW);
}

/** 当前章节的可重建索引。仅 sync 创建表，由主库持有连接，普通 OpenViking 查询无需 FTS5。 */
export class EmbeddedIndex {
  private stamp?: string;
  private readonly cache = new Map<string, DenseSection[]>();

  constructor(private readonly db: DatabaseSync) {}

  private current: EmbeddingConfig = DEFAULT_EMBEDDING;
  lastRequest?: { ok: boolean; at: number };
  get embedding(): Readonly<EmbeddingConfig> { return this.current; }

  pause() { this.current = { ...this.current, mode: 'fulltext' }; }

  private setIdentity(config: EmbeddingConfig) {
    this.db.exec('CREATE TABLE IF NOT EXISTS embedded_model(id INTEGER PRIMARY KEY, identity TEXT NOT NULL)');
    this.db.prepare('INSERT OR REPLACE INTO embedded_model VALUES(1, ?)').run(vectorIdentity(config));
  }

  private matches(config: EmbeddingConfig) {
    const tracked = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='embedded_model'").get();
    const stored = tracked ? this.db.prepare('SELECT identity FROM embedded_model WHERE id=1').get()?.identity
      : vectorIdentity(DEFAULT_EMBEDDING);
    return stored === vectorIdentity(config);
  }

  // 老库没有标记，沿用原 Ollama 向量。换模型时只替换可再生成的片段表，保留章节和 FTS。
  configure(config: EmbeddingConfig): void {
    if (this.ready()) this.atomic(() => {
      if (this.matches(config)) return;
      this.db.exec(`
        DROP TRIGGER embedded_saved;
        DROP TRIGGER embedded_removed;
        DROP INDEX embedded_pending;
        ALTER TABLE embedded_parts RENAME TO previous_parts;
      `);
      this.createParts(config.dimensions);
      this.db.exec(`
        INSERT INTO embedded_parts(section,chunk) SELECT section,chunk FROM previous_parts;
        DROP TABLE previous_parts;
        UPDATE embedded_stamp SET value=hex(randomblob(16));
      `);
      this.setIdentity(config);
    });
    if (vectorIdentity(config) !== vectorIdentity(this.current)) {
      this.lastRequest = undefined;
      this.cache.clear();
    }
    this.current = Object.freeze({ ...config });
  }

  coverage(sourceId: string, origin: string) {
    if (!this.ready()) return { total: 0, indexed: 0 };
    const row = this.db.prepare(`
      SELECT COUNT(*) AS total, COUNT(p.vector) AS indexed FROM embedded_parts p
      JOIN embedded_sections e ON e.id=p.section WHERE e.source_id=? AND e.origin=?
    `).get(sourceId, origin)!;
    return { total: Number(row.total), indexed: this.matches(this.current) ? Number(row.indexed) : 0 };
  }

  private ready(): boolean {
    return !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='embedded_sections'").get();
  }

  // 可组合进调用方的事务。查询期间两路候选与缓存标记共用一个 WAL 快照。
  private atomic<T>(work: () => T): T {
    this.db.exec('SAVEPOINT embedded_work');
    try {
      const result = work();
      this.db.exec('RELEASE embedded_work');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO embedded_work; RELEASE embedded_work');
      throw error;
    }
  }

  private create(): void {
    // AUTOINCREMENT 避免晚到的同内容、异路径向量误写重用的 rowid。
    // FTS 只保存倒排数据。缓存失效信号仅随向量变化，检索日志写入不触发重载。
    this.db.exec(`
      CREATE TABLE embedded_sections(
        id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, origin TEXT NOT NULL,
        uri TEXT NOT NULL, ord INTEGER NOT NULL, section_id TEXT NOT NULL,
        UNIQUE(source_id,uri,ord),
        FOREIGN KEY(source_id,uri,ord) REFERENCES sections(source_id,uri,ord) ON DELETE CASCADE
      );
      CREATE INDEX embedded_scope ON embedded_sections(source_id,origin);
      CREATE VIRTUAL TABLE embedded_fts USING fts5(
        file,heading,body,tokenize=${FTS_TOKENIZER},content='',contentless_delete=1
      );
      CREATE TRIGGER embedded_fts_delete AFTER DELETE ON embedded_sections BEGIN
        DELETE FROM embedded_fts WHERE rowid=OLD.id;
      END;
      CREATE TABLE embedded_stamp(value TEXT NOT NULL);
      INSERT INTO embedded_stamp VALUES(hex(randomblob(16)));
    `);
    this.createParts(this.embedding.dimensions);
    this.setIdentity(this.embedding);
  }

  private createParts(dimensions: number): void {
    if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 16384) throw new RangeError('无效的向量维度');
    this.db.exec(`
      CREATE TABLE embedded_parts(
        section INTEGER NOT NULL REFERENCES embedded_sections(id) ON DELETE CASCADE,
        chunk INTEGER NOT NULL, vector BLOB CHECK(length(vector)=${dimensions * 4}),
        PRIMARY KEY(section,chunk)
      );
      CREATE INDEX embedded_pending ON embedded_parts(section,chunk) WHERE vector IS NULL;
      CREATE TRIGGER embedded_saved AFTER UPDATE OF vector ON embedded_parts BEGIN
        UPDATE embedded_stamp SET value=hex(randomblob(16));
      END;
      CREATE TRIGGER embedded_removed AFTER DELETE ON embedded_parts WHEN OLD.vector IS NOT NULL BEGIN
        UPDATE embedded_stamp SET value=hex(randomblob(16));
      END;
    `);
  }

  /** 只暂存同一来源、同一路径当前已完成的片段。事务结束即释放，不持久化历史。 */
  replaceDocument(sourceId: string, origin: string, uri: string, content: string, write: () => void): void {
    this.atomic(() => {
      const vectors = new Map<string, Uint8Array>();
      const old = this.db.prepare('SELECT content FROM documents WHERE source_id=? AND uri=? AND origin=?')
        .get(sourceId, uri, origin);
      if (old && this.ready()) {
        const title = documentTitle(old.content as string);
        const sections = this.db.prepare(`
          SELECT e.id,s.heading,s.text FROM embedded_sections e JOIN sections s USING(source_id,uri,ord)
          WHERE e.source_id=? AND e.uri=? AND e.origin=?
        `);
        const parts = this.db.prepare('SELECT chunk,vector FROM embedded_parts WHERE section=? AND vector IS NOT NULL');
        for (const row of sections.iterate(sourceId, uri, origin)) {
          const input = modelInput(uri, title, row.heading as string, row.text as string);
          for (const part of parts.iterate(row.id!)) vectors.set(input(part.chunk as number), part.vector as Uint8Array);
        }
      }
      write();
      this.addMissing(sourceId, origin, { uri, title: documentTitle(content), vectors });
    });
  }

  sync(sourceId: string, origin: string): void {
    this.atomic(() => this.addMissing(sourceId, origin));
  }

  private addMissing(sourceId: string, origin: string, replacement?: Replacement): void {
    if (!this.ready()) this.create();
    // 主库 upsert 时删除并重建 sections，级联清理已变更的条目。这里只处理未建索引的章节。
    const rows = this.db.prepare(`
      SELECT s.uri,s.ord,s.heading,s.text,d.content_hash
      FROM sections s JOIN documents d USING(source_id,uri)
      WHERE s.source_id=? AND d.origin=? ${replacement ? 'AND s.uri=?' : ''} AND NOT EXISTS (
        SELECT 1 FROM embedded_sections e WHERE e.source_id=s.source_id AND e.uri=s.uri AND e.ord=s.ord
      ) ORDER BY s.uri,s.ord
    `);
    const add = this.db.prepare('INSERT INTO embedded_sections(source_id,origin,uri,ord,section_id) VALUES(?,?,?,?,?)');
    const terms = this.db.prepare('INSERT INTO embedded_fts(rowid,file,heading,body) VALUES(?,?,?,?)');
    const part = this.db.prepare('INSERT INTO embedded_parts(section,chunk,vector) VALUES(?,?,?)');
    for (const row of rows.iterate(sourceId, origin, ...(replacement ? [replacement.uri] : []))) {
      const { uri, ord, heading, text, content_hash } = row as {
        uri: string; ord: number; heading: string; text: string; content_hash: string;
      };
      if (!currentVersion(content_hash)) continue;
      const id = sectionId(sourceId, origin, content_hash, ord);
      const { lastInsertRowid } = add.run(sourceId, origin, uri, ord, id);
      terms.run(lastInsertRowid, ...[fileName(uri), heading, text].map(s => indexTerms(s).join(' ')));
      const input = replacement?.vectors.size ? modelInput(uri, replacement.title, heading, text) : undefined;
      for (let i = 0; ; i++) {
        part.run(lastInsertRowid, i, input ? replacement!.vectors.get(input(i)) ?? null : null);
        if (i * STRIDE + WINDOW >= text.length) break;
      }
    }
  }

  missing(sourceId: string, origin: string, limit: number): Array<Pending & { text: string }> {
    if (!Number.isSafeInteger(limit) || limit <= 0 || !this.ready() || !this.matches(this.current)) return [];
    return this.atomic(() => {
      const rows = this.db.prepare(`
        SELECT e.id AS rowid,e.section_id AS sectionId,e.uri,e.ord,p.chunk
        FROM embedded_parts p INDEXED BY embedded_pending JOIN embedded_sections e ON e.id=p.section
        WHERE e.source_id=? AND e.origin=? AND p.vector IS NULL ORDER BY p.section,p.chunk LIMIT ?
      `).all(sourceId, origin, limit) as unknown as Array<Pending & { uri: string; ord: number }>;
      if (!rows.length) return [];
      // 每批按文档、章节复用原文，不为每个片段复制完整文档。
      const doc = this.db.prepare('SELECT content FROM documents WHERE source_id=? AND uri=?');
      const section = this.db.prepare('SELECT heading,text FROM sections WHERE source_id=? AND uri=? AND ord=?');
      let previous: string | undefined;
      let previousId: number | undefined;
      let title = '';
      let input: ReturnType<typeof modelInput>;
      return rows.map(({ rowid, sectionId, uri, ord, chunk }) => {
        if (previous !== uri) {
          previous = uri;
          title = documentTitle(doc.get(sourceId, uri)!.content as string);
        }
        if (previousId !== rowid) {
          previousId = rowid;
          const row = section.get(sourceId, uri, ord)!;
          input = modelInput(uri, title, row.heading as string, row.text as string);
        }
        return { rowid, sectionId, chunk, text: input(chunk) };
      });
    });
  }

  save(batch: Array<Pending & { vector: Float32Array }>): void {
    if (!batch.length || !this.ready()) return;
    this.atomic(() => {
      if (!this.matches(this.current)) return;
      const write = this.db.prepare(`
        UPDATE embedded_parts SET vector=? WHERE section=? AND chunk=? AND vector IS NULL
        AND EXISTS(SELECT 1 FROM embedded_sections WHERE id=embedded_parts.section AND section_id=?)
      `);
      for (const { vector, rowid, chunk, sectionId } of batch) {
        checkVector(vector, this.embedding.dimensions);
        write.run(vector, rowid, chunk, sectionId);
      }
    });
  }

  hasVectors(sourceId: string, origin: string): boolean {
    return this.ready() && this.matches(this.current) && !!this.db.prepare(`
      SELECT 1 FROM embedded_sections e JOIN embedded_parts p ON p.section=e.id
      WHERE e.source_id=? AND e.origin=? AND p.vector IS NOT NULL LIMIT 1
    `).get(sourceId, origin);
  }

  private vectors(sourceId: string, origin: string): DenseSection[] {
    const stamp = this.db.prepare('SELECT value FROM embedded_stamp').get()!.value as string;
    if (this.stamp !== stamp) {
      this.cache.clear();
      this.stamp = stamp;
    }
    const key = JSON.stringify([sourceId, origin]);
    const found = this.cache.get(key);
    if (found) return found;
    const sections: DenseSection[] = [];
    const rows = this.db.prepare(`
      SELECT e.id AS rowid,e.uri,e.section_id AS sectionId,p.vector
      FROM embedded_sections e JOIN embedded_parts p ON p.section=e.id
      WHERE e.source_id=? AND e.origin=? AND p.vector IS NOT NULL ORDER BY e.id,p.chunk
    `);
    for (const row of rows.iterate(sourceId, origin)) {
      const { rowid, uri, sectionId, vector } = row as unknown as Ref & { vector: Uint8Array };
      if (sections.at(-1)?.rowid !== rowid) sections.push({ rowid, uri, sectionId, parts: [] });
      sections.at(-1)!.parts.push(new Float32Array(vector.buffer, vector.byteOffset, this.embedding.dimensions));
    }
    this.cache.set(key, sections);
    return sections;
  }

  search(sourceId: string, origin: string, query: string, vector?: Float32Array): Hit[] {
    return this.searchSources([{ id: sourceId, origin }], query, vector);
  }

  /** 同一工作区的目录共用排名，只有允许的 (来源, 目录指纹) 组合进入候选。 */
  searchSources(sources: readonly { id: string; origin: string }[], query: string, vector?: Float32Array): Hit[] {
    if (!sources.length || !this.ready()) return [];
    if (vector) checkVector(vector, this.embedding.dimensions);
    return this.atomic(() => {
      const match = matchExpression(query);
      const lexical = match ? this.db.prepare(`
        SELECT e.id AS rowid,e.uri,e.section_id AS sectionId
        FROM embedded_fts JOIN embedded_sections e ON e.id=embedded_fts.rowid
        WHERE embedded_fts MATCH ? AND (e.source_id,e.origin) IN (VALUES ${sources.map(() => '(?,?)').join(',')})
        ORDER BY bm25(embedded_fts,2,4,1),e.id LIMIT ${TOP}
      `).all(match, ...sources.flatMap(s => [s.id, s.origin])) as unknown as Ref[] : [];

      const dense = vector && this.matches(this.current) ? sources.flatMap(s => this.vectors(s.id, s.origin)).map(({ rowid, uri, sectionId, parts }) => {
        let similarity = -Infinity;
        for (const v of parts) {
          let score = 0;
          for (let j = 0; j < vector.length; j++) score += vector[j]! * v[j]!;
          similarity = Math.max(similarity, score);
        }
        return { rowid, uri, sectionId, similarity };
      }).sort((a, b) => b.similarity - a.similarity).slice(0, TOP) : [];

      // 先放向量，平分时与离线实验一致。按库内行号去重，同内容不同 URI 仍是两条证据。
      const hits = new Map<number, Hit>();
      const scale = dense.length && lexical.length ? 21 / 2 : 21;
      for (const list of [dense, lexical]) {
        list.forEach(({ rowid, ...ref }, rank) => {
          const hit = hits.get(rowid) ?? { ...ref, score: 0 };
          hit.score += scale / (21 + rank);
          hits.set(rowid, hit);
        });
      }
      const ranked = [...hits.values()].sort((a, b) => b.score - a.score);
      // 保留融合前两名，再补入语义前两名中尚未出现的章节。沿用相应名次的分数，
      // 避免下游跨源排序再次挤掉仅在语义侧命中的改写问题。对象按行去重。
      if (dense.length && lexical.length && ranked.length > 2) {
        const ordered = new Set([...ranked.slice(0, 2), ...dense.slice(0, 2).map(d => hits.get(d.rowid)!), ...ranked]);
        return [...ordered].slice(0, TOP).map((hit, i) => ({ ...hit, score: ranked[i]!.score }));
      }
      return ranked.slice(0, TOP);
    });
  }
}
