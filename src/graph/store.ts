import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface GraphEdge {
  sourceId: string;
  targetId: string;
  kind: 'source' | 'anchor' | 'lexical';
  weight: number;
}

/** Engram 图边存储：复用 units.db，边按 source/target/kind 唯一。 */
export class GraphStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS unit_edges (
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        weight REAL NOT NULL,
        PRIMARY KEY (source_id, target_id, kind)
      );
      CREATE INDEX IF NOT EXISTS idx_unit_edges_source ON unit_edges(source_id);
      CREATE INDEX IF NOT EXISTS idx_unit_edges_target ON unit_edges(target_id);
    `);
  }

  clear(): void {
    this.db.exec('DELETE FROM unit_edges');
  }

  replace(edges: readonly GraphEdge[]): void {
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM unit_edges');
      const insert = this.db.prepare(
        'INSERT OR REPLACE INTO unit_edges(source_id, target_id, kind, weight) VALUES(?, ?, ?, ?)',
      );
      for (const edge of edges) insert.run(edge.sourceId, edge.targetId, edge.kind, edge.weight);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  load(): GraphEdge[] {
    const rows = this.db.prepare('SELECT source_id, target_id, kind, weight FROM unit_edges').all() as Array<{
      source_id: string;
      target_id: string;
      kind: GraphEdge['kind'];
      weight: number;
    }>;
    return rows.map((row) => ({
      sourceId: row.source_id,
      targetId: row.target_id,
      kind: row.kind,
      weight: Number(row.weight),
    }));
  }

  count(): number {
    const row = this.db.prepare('SELECT count(*) AS n FROM unit_edges').get() as { n: number };
    return Number(row.n);
  }

  close(): void {
    this.db.close();
  }
}
