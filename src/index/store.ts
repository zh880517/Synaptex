import { constants, copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { KbFileRef, KbSection, SearchContext, SectionStore, SourceScope } from '../types.js';

import { sectionId } from '../kb/pointer.js';
import { FullTextIndex } from './full-text.js';
import { EmbeddedIndex } from './embedded.js';

const SCHEMA_VERSION = 3;

/** 备份文件名时间戳：UTC `yyyyMMddHHmmss`（定宽，字典序即时间序）。 */
export function formatBackupTimestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

/** 同一秒内最多尝试的备份序号；达到上限视为异常，避免死循环。 */
const MAX_BACKUP_SEQ = 100;

/** 带 `COPYFILE_EXCL` 的复制：目标已存在时抛 EEXIST，绝不覆盖既有备份。 */
const copyFileExclusive = (source: string, destination: string): void => {
  copyFileSync(source, destination, constants.COPYFILE_EXCL);
};

/**
 * 把 db 文件复制为同目录 `<db>.bak-<UTC yyyyMMddHHmmss>`；同秒冲突追加 `-2`、`-3`… 保证唯一。
 * 只做文件级复制，不负责 WAL checkpoint（调用方须在复制前处理，见 IndexStore.backupBeforeMigration）。
 * 复制失败（不可写、磁盘满等）原样抛出，由调用方 fail fast、不继续迁移。
 */
function backupDatabaseFile(
  dbFile: string,
  now: Date = new Date(),
  copyFile: (source: string, destination: string) => void = copyFileExclusive,
): string {
  const timestamp = formatBackupTimestamp(now);
  for (let seq = 1; seq <= MAX_BACKUP_SEQ; seq += 1) {
    const candidate = seq === 1
      ? `${dbFile}.bak-${timestamp}`
      : `${dbFile}.bak-${timestamp}-${seq}`;
    try {
      copyFile(dbFile, candidate);
      return candidate;
    } catch (error) {
      // 同秒已有备份：换序号重试；其它错误（权限/磁盘等）直接抛出。
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`迁移前备份失败：${MAX_BACKUP_SEQ} 次尝试仍无法获得唯一备份文件名（${dbFile}.bak-${timestamp}-*）`);
}

/** IndexStore 构造选项；时间与复制实现在测试中可注入（生产用默认值）。 */
export interface IndexStoreOptions {
  /** 备份文件名时间戳来源，缺省 `new Date()`。 */
  now?: () => Date;
  /** 备份复制实现，缺省 `fs.copyFileSync(..., COPYFILE_EXCL)`。 */
  copyFile?: (source: string, destination: string) => void;
}

export interface DocumentRecord {
  origin: string | null;
  contentHash: string;
  content: string;
  modTime: string | null;
  size: number;
  sourceId: string;
  project: string;
}

type DocumentArgs = [
  uri: string, contentHash: string, modTime: string | null, size: number,
  content: string, sections: readonly KbSection[], sourceId?: string, project?: string, origin?: string,
];

export interface SourceCount {
  sourceId: string;
  documents: number;
  sections: number;
}

/** 只读统计的时间窗口；`sinceMs` 为 Unix 毫秒，含边界（created_at >= sinceMs）。 */
export interface StatsWindowOptions {
  sinceMs?: number;
}

/** retrieval_log 按 project 分组计数；project 为 NULL（旧日志无 context）单独成组。 */
export interface RetrievalProjectCount {
  project: string | null;
  count: number;
}

/** retrieval_log 按 scopes_json 组合分组计数；NULL/非法 JSON 归入 `scopes: null`，顺序固定 project→global。 */
export interface RetrievalScopesCount {
  scopes: SourceScope[] | null;
  count: number;
}

/** retrieval_log 只读汇总（`/api/stats`）。 */
export interface RetrievalStats {
  count: number;
  degraded: number;
  /** 最近秩（nearest-rank）p50，单位毫秒；空库为 null。 */
  p50: number | null;
  /** 最近秩 p95，单位毫秒；空库为 null。 */
  p95: number | null;
  /** 按 project 计数：count 降序 → project 升序（NULL 最后）；空库为 []。 */
  byProject: RetrievalProjectCount[];
  /** 按 scopes_json 组合计数（顺序归一化为 project→global）：count 降序 → JSON 升序（NULL 最后）；空库为 []。 */
  byScopes: RetrievalScopesCount[];
}

/** feedback 只读计数（`/api/stats.feedback`）。 */
export interface FeedbackCounts {
  count: number;
  negative: number;
  /** 关联了检索日志（query_id 非 NULL）的反馈条数。 */
  withQuery: number;
}

/** byScopes 的固定排序：project 在前、global 在后（报告口径；与调用方书写顺序无关）。 */
const SCOPE_ORDER: readonly SourceScope[] = Object.freeze(['project', 'global']);

/**
 * 解析 retrieval_log.scopes_json；NULL/非法 JSON/非 project|global 一律归为 null（不抛错）。
 * 合法组合去重后按固定顺序（project, global）归一化：`["global","project"]` 与
 * `["project","global"]` 归为同一组，`["global","global"]` 归为 `["global"]`，避免同一组合
 * 因书写顺序/重复项被拆成多个统计分组。
 */
function parseScopesJson(raw: string | null): SourceScope[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const seen = new Set<SourceScope>();
    for (const item of parsed) {
      if (item !== 'project' && item !== 'global') return null;
      seen.add(item);
    }
    if (seen.size === 0) return null;
    return SCOPE_ORDER.filter((scope) => seen.has(scope));
  } catch {
    return null;
  }
}

/** 分组排序比较器：null 永远排最后，其余按字典序。 */
function compareNullableKey(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

/**
 * SQLite 章节索引（node:sqlite，同步 API）。
 *
 * 只做本地派生索引：文档正文 + 章节；检索候选仍由 OpenViking find 提供。
 * 写入按文档单事务；读路径只查 sections，供 Gateway 的 sectionResolver 使用。
 * v3 同时用 source_id 和 uri 标识文档，隔离旧版归属不可靠的正文。
 * 旧库（user_version < 3 且已有表）在 ALTER/迁移前自动备份 db 文件，备份失败则不迁移（fail fast）。
 */
export class IndexStore implements SectionStore {
  private readonly db: DatabaseSync;
  readonly embedded: EmbeddedIndex;
  private readonly fullText = new Map<string, FullTextIndex>();

  /** 迁移前备份路径；仅在本次构造真的做过备份时非 null，构造失败提示回滚位置用。 */
  private backupPath: string | null = null;

  constructor(file: string, options: IndexStoreOptions = {}) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.embedded = new EmbeddedIndex(this.db);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;');
      // 旧库迁移前先做文件级备份（含 WAL checkpoint）；这一步不写 schema，备份失败就不进入任何迁移写入。
      if (this.needsMigrationBackup()) this.backupBeforeMigration(file, options);
      this.db.exec('PRAGMA journal_mode = WAL;');
      // 建立兼容旧库的基础表，并在同一事务内迁移至当前结构。
      this.transaction(() => {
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
      });
    } catch (error) {
      // 建表/迁移失败 fail fast：先关句柄再抛，避免构造失败泄漏连接；备份文件保留供人工回滚。
      try { this.db.close(); } catch { /* ignore */ }
      if (this.backupPath !== null && error instanceof Error) {
        error.message = `${error.message}（迁移前备份保留在 ${this.backupPath}）`;
      }
      throw error;
    }
  }

  /**
   * 是否需要迁移前备份：user_version < 3（v2 及更早）且库里已有表。
   * 全新空库（无任何用户表）不备份；已是 v3 的库不备份。
   */
  private needsMigrationBackup(): boolean {
    const versionRow = this.db.prepare('PRAGMA user_version').get() as
      | { user_version?: number }
      | undefined;
    if (Number(versionRow?.user_version ?? 0) >= SCHEMA_VERSION) return false;
    const tableRow = this.db.prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
    ).get() as { n?: number } | undefined;
    return Number(tableRow?.n ?? 0) > 0;
  }

  /**
   * 在 ALTER/建表之前把 db 文件复制一份。
   *
   * WAL 处理：WAL 库中“已提交但尚未 checkpoint”的页只在 `-wal` 里，直接复制主文件会得到缺数据的
   * 快照。这里先 `PRAGMA wal_checkpoint(TRUNCATE)` 把已提交页写回主文件并清空 WAL，再只复制主文件，
   * 因此备份是自洽单文件（不需要也不应复制易失的 `-wal`/`-shm`）。checkpoint 未完成（busy）时
   * 不肯复制、直接抛错，避免产出“看起来成功但少了数据”的备份。
   */
  private backupBeforeMigration(file: string, options: IndexStoreOptions): void {
    const journal = this.db.prepare('PRAGMA journal_mode').get() as
      | { journal_mode?: string }
      | undefined;
    if (String(journal?.journal_mode ?? '').toLowerCase() === 'wal') {
      const rows = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all() as Array<{ busy?: number }>;
      if (Number(rows[0]?.busy ?? 0) !== 0) {
        throw new Error(`迁移前备份失败：WAL checkpoint 未完成（busy），拒绝在不一致状态下复制 ${file}`);
      }
    }
    this.backupPath = backupDatabaseFile(file, options.now?.() ?? new Date(), options.copyFile);
  }

  /** 事务内幂等迁移：table_info 补列 + source 索引 + user_version。 */
  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    const version = Number(row?.user_version ?? 0);
    if (version > SCHEMA_VERSION) throw new Error('不支持更高版本的索引');
    if (version < SCHEMA_VERSION) {
      this.ensureColumn('documents', 'source_id', "TEXT NOT NULL DEFAULT 'default'");
      this.ensureColumn('documents', 'project', "TEXT NOT NULL DEFAULT ''");
      this.ensureColumn('retrieval_log', 'project', 'TEXT');
      this.ensureColumn('retrieval_log', 'scopes_json', 'TEXT');
      // NULL origin quarantines legacy rows until fetched from the configured endpoint.
      this.db.exec(`
        CREATE TABLE documents_v3 (
          source_id TEXT NOT NULL, uri TEXT NOT NULL, origin TEXT,
          content_hash TEXT NOT NULL, mod_time TEXT, size INTEGER NOT NULL,
          content TEXT NOT NULL, fetched_at INTEGER NOT NULL, project TEXT NOT NULL,
          PRIMARY KEY(source_id, uri)
        );
        INSERT INTO documents_v3
          SELECT source_id, uri, NULL, content_hash, mod_time, size, content, fetched_at, project FROM documents;
        CREATE TABLE sections_v3 (
          source_id TEXT NOT NULL, uri TEXT NOT NULL, ord INTEGER NOT NULL,
          heading TEXT NOT NULL, level INTEGER NOT NULL, text TEXT NOT NULL,
          PRIMARY KEY(source_id, uri, ord),
          FOREIGN KEY(source_id, uri) REFERENCES documents_v3(source_id, uri) ON DELETE CASCADE
        );
        INSERT INTO sections_v3
          SELECT d.source_id, s.uri, s.ord, s.heading, s.level, s.text FROM sections s JOIN documents d USING(uri);
        DROP TABLE sections;
        DROP TABLE documents;
        ALTER TABLE documents_v3 RENAME TO documents;
        ALTER TABLE sections_v3 RENAME TO sections;
        CREATE INDEX idx_documents_source ON documents(source_id);
        CREATE INDEX idx_sections_uri ON sections(uri);
        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((item) => item.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  getSections(uri: string, sourceId?: string, origin?: string): KbSection[] | null {
    const rows = this.db.prepare(`
      SELECT s.*, d.origin, d.content_hash FROM sections s JOIN documents d USING(source_id,uri)
      WHERE s.uri=? AND d.origin IS NOT NULL AND (? IS NULL OR s.source_id=?)
        AND (? IS NULL OR d.origin=?) ORDER BY s.source_id, s.ord
    `).all(uri, sourceId ?? null, sourceId ?? null, origin ?? null, origin ?? null) as Array<{
      source_id: string; origin: string; content_hash: string; ord: number; heading: string; level: number; text: string;
    }>;
    if (!rows.length) return null;
    return rows.map(row => ({
      uri, sourceId: row.source_id, sectionId: sectionId(row.source_id, row.origin, row.content_hash, row.ord),
      heading: row.heading, level: row.level, text: row.text,
    }));
  }

  getDocument(uri: string, sourceId?: string): DocumentRecord | null {
    const rows = this.db.prepare(
      'SELECT * FROM documents WHERE uri=? AND (? IS NULL OR source_id=?) LIMIT 2',
    ).all(uri, sourceId ?? null, sourceId ?? null);
    if (rows.length !== 1) return null;
    const row = rows[0] as {
      origin: string | null;
      content_hash: string;
      content: string;
      mod_time: string | null;
      size: number;
      source_id: string;
      project: string;
    } | undefined;
    if (!row) return null;
    return {
      origin: row.origin,
      contentHash: row.content_hash,
      content: row.content,
      modTime: row.mod_time,
      size: Number(row.size),
      sourceId: row.source_id,
      project: row.project,
    };
  }

  touchDocumentMetadata(file: KbFileRef, sourceId: string, hash: string): void {
    this.db.prepare('UPDATE documents SET mod_time=?,size=? WHERE source_id=? AND uri=? AND content_hash=?')
      .run(file.modTime, file.size, sourceId, file.uri, hash);
  }

  /** 工作区扫描先比对元数据，不取正文。 */
  getDocumentFingerprint(uri: string, sourceId = 'default') {
    return this.db.prepare(`
      SELECT origin,content_hash AS contentHash,mod_time AS modTime,size
      FROM documents WHERE source_id=? AND uri=?
    `).get(sourceId, uri) as Pick<DocumentRecord, 'origin' | 'contentHash' | 'modTime' | 'size'> | undefined;
  }

  /** 默认路径从不调用，未启用 FTS5 或实验失败时交给 Gateway 保留远端语义。 */
  searchLocal(sourceId: string, origin: string, query: string, limit: number, maxAgeMs: number) {
    if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 || !Number.isSafeInteger(limit) || limit <= 0) return [];
    try {
      let index = this.fullText.get(sourceId);
      if (!index || index.origin !== origin) {
        this.dropFullText(sourceId);
        index = new FullTextIndex(sourceId, origin);
        this.fullText.set(sourceId, index);
      }
      return this.readTransaction(() => index.search(this.db, query, limit, maxAgeMs));
    } catch (error) {
      this.dropFullText(sourceId);
      throw error;
    }
  }

  private dropFullText(sourceId: string): void {
    this.fullText.get(sourceId)?.close();
    this.fullText.delete(sourceId);
  }

  upsertDocument(...args: DocumentArgs): void {
    this.writeDocument(args, false);
  }

  /** 工作区单篇更新时，同一事务内替换原文和检索索引。 */
  syncMarkdownDocument(...args: DocumentArgs): void {
    this.writeDocument(args, true);
  }

  private writeDocument(args: DocumentArgs, embedded: boolean): void {
    const [uri, contentHash, modTime, size, content, sections, sourceId = 'default', project = '', origin = ''] = args;
    const write = () => {
      this.db.prepare(`
        INSERT INTO documents(uri, content_hash, mod_time, size, content, fetched_at, source_id, project, origin)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id,uri) DO UPDATE SET
          origin = excluded.origin,
          content_hash = excluded.content_hash,
          mod_time = excluded.mod_time,
          size = excluded.size,
          content = excluded.content,
          fetched_at = excluded.fetched_at,
          source_id = excluded.source_id,
          project = excluded.project
      `).run(uri, contentHash, modTime, size, content, Date.now(), sourceId, project, origin);
      this.db.prepare('DELETE FROM sections WHERE uri = ? AND source_id=?').run(uri, sourceId);
      const insert = this.db.prepare(
        'INSERT INTO sections(source_id, uri, ord, heading, level, text) VALUES(?, ?, ?, ?, ?, ?)',
      );
      sections.forEach((section, index) => {
        insert.run(sourceId, uri, index, section.heading, section.level, section.text);
      });
    };
    if (embedded) this.embedded.replaceDocument(sourceId, origin, uri, content, write);
    else this.transaction(write);
    this.fullText.get(sourceId)?.invalidate(uri);
  }

  /**
   * 只修改同一来源的项目，不允许跨来源接管正文。
   * 返回是否命中该文档。
   */
  touchOwnership(uri: string, sourceId = 'default', project = ''): boolean {
    const info = this.db.prepare(
      'UPDATE documents SET project = ? WHERE source_id = ? AND uri = ?',
    ).run(project, sourceId, uri);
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
      const del = this.db.prepare('DELETE FROM documents WHERE uri = ? AND (? IS NULL OR source_id = ?)');
      for (const uri of all) {
        if (present.has(uri)) continue;
        removed += Number(del.run(uri, sourceId ?? null, sourceId ?? null).changes);
      }
    });
    if (removed) {
      for (const [id, index] of this.fullText) {
        if (sourceId !== undefined && sourceId !== id) continue;
        for (const uri of all) if (!present.has(uri)) index.invalidate(uri);
      }
    }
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
    for (const id of this.fullText.keys()) if (!sourceIds.includes(id)) this.dropFullText(id);
    return removed;
  }

  /** 每个按批发布的目录只记最后一次成功同步的标记。切回监听模式时清除旧标记。 */
  workspacePublications(ids: string[]): Map<string, string> {
    if (!ids.length && !this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workspace_publications'").get()) {
      return new Map();
    }
    this.db.exec('CREATE TABLE IF NOT EXISTS workspace_publications (source_id TEXT PRIMARY KEY, stamp TEXT NOT NULL)');
    const rows = this.db.prepare('SELECT source_id,stamp FROM workspace_publications').all();
    const current = new Map<string, string>();
    for (const { source_id, stamp } of rows) {
      if (ids.includes(String(source_id))) current.set(String(source_id), String(stamp));
      else this.db.prepare('DELETE FROM workspace_publications WHERE source_id=?').run(String(source_id));
    }
    return current;
  }

  markWorkspacePublication(id: string, stamp: string): void {
    this.db.prepare('INSERT OR REPLACE INTO workspace_publications(source_id, stamp) VALUES(?,?)').run(id, stamp);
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
      LEFT JOIN sections s ON s.uri = d.uri AND s.source_id = d.source_id
      GROUP BY d.source_id
      ORDER BY d.source_id
    `).all() as Array<{ source_id: string; documents: number; sections: number }>;
    return rows.map((row) => ({
      sourceId: row.source_id,
      documents: Number(row.documents),
      sections: Number(row.sections),
    }));
  }

  /**
   * 检索日志只读汇总（`/api/stats`）。所有 SELECT 包在一个只读事务里，
   * 保证 count/分位数/分组来自同一 WAL 快照；只读，不写库。
   *
   * 口径：
   * - count/degraded：`retrieval_log` 行数 / degraded=1 行数；
   * - p50/p95：按 `latency_ms` 升序的最近秩（nearest-rank，rank=ceil(p/100*n)），空库为 null；
   * - byProject：按 `project` 分组（NULL = 旧日志无 context），count 降序 → project 升序；
   * - byScopes：按 `scopes_json` 解码后的组合分组（NULL/非法 = null；顺序归一化为 project→global，
   *   同一组合的逆序/重复书写合并为一组），count 降序 → JSON 升序。
   */
  retrievalStats(options: StatsWindowOptions = {}): RetrievalStats {
    const sinceMs = options.sinceMs;
    const where = sinceMs === undefined ? '' : ' WHERE created_at >= ?';
    const params: number[] = sinceMs === undefined ? [] : [sinceMs];
    return this.readTransaction(() => {
      const totals = this.db.prepare(
        `SELECT count(*) AS n, coalesce(sum(degraded), 0) AS degraded FROM retrieval_log${where}`,
      ).get(...params) as { n: number; degraded: number };
      const count = Number(totals.n);

      /** 最近秩分位：数 count 已知，用 ORDER BY + LIMIT/OFFSET 只取目标行，不物化全部延迟。 */
      const percentile = (p: number): number | null => {
        if (count === 0) return null;
        const rank = Math.min(Math.max(Math.ceil((p / 100) * count), 1), count);
        const row = this.db.prepare(
          `SELECT latency_ms FROM retrieval_log${where} ORDER BY latency_ms LIMIT 1 OFFSET ?`,
        ).get(...params, rank - 1) as { latency_ms: number } | undefined;
        return row === undefined ? null : Number(row.latency_ms);
      };

      const projectGroups = new Map<string | null, number>();
      const projectRows = this.db.prepare(
        `SELECT project, count(*) AS n FROM retrieval_log${where} GROUP BY project`,
      ).all(...params) as Array<{ project: string | null; n: number }>;
      for (const row of projectRows) {
        projectGroups.set(row.project, Number(row.n));
      }
      const byProject: RetrievalProjectCount[] = [...projectGroups]
        .map(([project, n]) => ({ project, count: n }))
        .sort((a, b) => b.count - a.count || compareNullableKey(a.project, b.project));

      const scopesGroups = new Map<string | null, RetrievalScopesCount>();
      const scopesRows = this.db.prepare(
        `SELECT scopes_json, count(*) AS n FROM retrieval_log${where} GROUP BY scopes_json`,
      ).all(...params) as Array<{ scopes_json: string | null; n: number }>;
      for (const row of scopesRows) {
        const scopes = parseScopesJson(row.scopes_json);
        const key = scopes === null ? null : JSON.stringify(scopes);
        const existing = scopesGroups.get(key);
        if (existing) {
          existing.count += Number(row.n);
        } else {
          scopesGroups.set(key, { scopes, count: Number(row.n) });
        }
      }
      const byScopes: RetrievalScopesCount[] = [...scopesGroups]
        .map(([key, group]) => ({ key, group }))
        .sort((a, b) => b.group.count - a.group.count || compareNullableKey(a.key, b.key))
        .map((entry) => entry.group);

      return {
        count,
        degraded: Number(totals.degraded),
        p50: percentile(50),
        p95: percentile(95),
        byProject,
        byScopes,
      };
    });
  }

  /**
   * feedback 只读计数（`/api/stats.feedback`）；`sinceMs` 与 retrieval 同窗口语义，只读不写库。
   * count = 反馈总条数；negative = negative=1 条数；withQuery = query_id 非 NULL 条数。
   */
  feedbackCounts(options: StatsWindowOptions = {}): FeedbackCounts {
    const sinceMs = options.sinceMs;
    const where = sinceMs === undefined ? '' : ' WHERE created_at >= ?';
    const params: number[] = sinceMs === undefined ? [] : [sinceMs];
    return this.readTransaction(() => {
      const row = this.db.prepare(
        `SELECT count(*) AS n,
                coalesce(sum(negative), 0) AS negative,
                coalesce(sum(CASE WHEN query_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS with_query
         FROM feedback${where}`,
      ).get(...params) as { n: number; negative: number; with_query: number };
      return {
        count: Number(row.n),
        negative: Number(row.negative),
        withQuery: Number(row.with_query),
      };
    });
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

  /** 读取最近检索日志供历史库迁移，调用方负责按保留期写入独立历史表。 */
  recentRetrievalLogs(sinceMs: number): Array<{
    id: number; query: string; resultsJson: string; latencyMs: number; degraded: boolean; createdAt: number;
  }> {
    const rows = this.db.prepare(
      'SELECT id, query, results_json, latency_ms, degraded, created_at FROM retrieval_log WHERE created_at >= ? ORDER BY id',
    ).all(sinceMs) as Array<{
      id: number; query: string; results_json: string; latency_ms: number; degraded: number; created_at: number;
    }>;
    return rows.map(row => ({
      id: Number(row.id), query: String(row.query), resultsJson: String(row.results_json),
      latencyMs: Number(row.latency_ms), degraded: Number(row.degraded) !== 0, createdAt: Number(row.created_at),
    }));
  }

  logFeedback(queryId: number | null, usedIds: readonly string[], negative: boolean): void {
    this.db.prepare(
      'INSERT INTO feedback(query_id, used_json, negative, created_at) VALUES(?, ?, ?, ?)',
    ).run(queryId, JSON.stringify(usedIds), negative ? 1 : 0, Date.now());
  }

  close(): void {
    for (const id of this.fullText.keys()) this.dropFullText(id);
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

  /**
   * 只读事务：多条 SELECT 读到同一 WAL 快照（统计口径里的 count/分位数/分组互不撕裂）。
   * 只执行 BEGIN/COMMIT/ROLLBACK，不写任何表。
   */
  private readTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }
}
