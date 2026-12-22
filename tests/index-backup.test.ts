/**
 * M1.4-T5a：索引迁移前自动备份回归。
 *
 * 覆盖真实行为：v0 旧库在迁移前产出逐字节快照（含旧数据、无 v2 新列）；已是 v3 / 新建空库不备份；
 * 备份命名（UTC yyyyMMddHHmmss）与同秒唯一序号；备份失败 fail fast 不迁移；WAL 旧库先 checkpoint
 * 再复制，备份包含仍留在 -wal 里的已提交数据。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { IndexStore, formatBackupTimestamp } from '../src/index/store.js';

const LEGACY_URI = 'viking://kb/legacy.md';
const LEGACY_CONTENT = '# legacy 旧正文\n';

/** M1.1 旧版 schema（documents 无 source_id/project，retrieval_log 无 project/scopes_json），user_version 留 0。 */
const OLD_SCHEMA = `
  CREATE TABLE documents (
    uri TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    mod_time TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    content TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
  CREATE TABLE sections (
    uri TEXT NOT NULL REFERENCES documents(uri) ON DELETE CASCADE,
    ord INTEGER NOT NULL,
    heading TEXT NOT NULL,
    level INTEGER NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (uri, ord)
  );
  CREATE INDEX idx_sections_uri ON sections(uri);
  CREATE TABLE retrieval_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    query TEXT NOT NULL,
    results_json TEXT NOT NULL,
    latency_ms INTEGER NOT NULL,
    degraded INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    query_id INTEGER,
    used_json TEXT NOT NULL,
    negative INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
`;

const OLD_DOCUMENTS_COLUMNS = ['uri', 'content_hash', 'mod_time', 'size', 'content', 'fetched_at'];
const OLD_RETRIEVAL_LOG_COLUMNS = ['id', 'query', 'results_json', 'latency_ms', 'degraded', 'created_at'];

function tempDb(): { dir: string; file: string } {
  const dir = makeTempDir('synaptex-index-backup-');
  return { dir, file: path.join(dir, 'index.db') };
}

/** 目录中 `<db>.bak-*` 备份文件名（升序 = 时间序）。 */
function backupNames(dir: string, dbFileName = 'index.db'): string[] {
  return readdirSync(dir)
    .filter((name) => name.startsWith(`${dbFileName}.bak-`))
    .sort();
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  return Number(row.user_version);
}

function countRows(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as { n: number };
  return Number(row.n);
}

/** 构造 v0 旧库（M1.1 schema、user_version=0），含 1 篇旧文档 + 1 章节 + 1 条检索日志。 */
function createV0LegacyDb(dbFile: string): void {
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(OLD_SCHEMA);
    db.prepare(
      'INSERT INTO documents(uri, content_hash, mod_time, size, content, fetched_at) VALUES(?, ?, ?, ?, ?, ?)',
    ).run(LEGACY_URI, 'hash-legacy', '2026-01-01T00:00:00Z', LEGACY_CONTENT.length, LEGACY_CONTENT, 1);
    db.prepare('INSERT INTO sections(uri, ord, heading, level, text) VALUES(?, ?, ?, ?, ?)')
      .run(LEGACY_URI, 0, '旧章节', 1, '旧正文');
    db.prepare(
      'INSERT INTO retrieval_log(query, results_json, latency_ms, degraded, created_at) VALUES(?, ?, ?, ?, ?)',
    ).run('旧查询', '[]', 5, 0, 1);
    // 不设 user_version：保持 0，即最老版本的旧库。
  } finally {
    db.close();
  }
}

/**
 * 子进程脚本：在 WAL 模式建 v0 旧库并写入数据后**不 close 直接 exit**，
 * 模拟进程异常退出 —— 已提交页仍留在 `-wal`，主文件是 stale 快照。
 */
function walCrashWriterSource(): string {
  return `import { DatabaseSync } from 'node:sqlite';
const dbFile = process.argv[2];
const db = new DatabaseSync(dbFile);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(${JSON.stringify(OLD_SCHEMA)});
db.prepare('INSERT INTO documents(uri, content_hash, mod_time, size, content, fetched_at) VALUES(?, ?, ?, ?, ?, ?)')
  .run(${JSON.stringify(LEGACY_URI)}, 'hash-legacy', '2026-01-01T00:00:00Z', ${LEGACY_CONTENT.length}, ${JSON.stringify(LEGACY_CONTENT)}, 1);
db.prepare('INSERT INTO sections(uri, ord, heading, level, text) VALUES(?, ?, ?, ?, ?)')
  .run(${JSON.stringify(LEGACY_URI)}, 0, '旧章节', 1, '旧正文');
db.prepare('INSERT INTO retrieval_log(query, results_json, latency_ms, degraded, created_at) VALUES(?, ?, ?, ?, ?)')
  .run('旧查询', '[]', 5, 0, 1);
process.exit(0);
`;
}

test('IndexStore：v0 旧库在迁移前自动备份，备份是迁移前字节快照且保留旧数据', () => {
  const { dir, file: dbFile } = tempDb();
  try {
    createV0LegacyDb(dbFile);
    const beforeBytes = readFileSync(dbFile);
    const stampBefore = formatBackupTimestamp(new Date());
    const store = new IndexStore(dbFile);
    const stampAfter = formatBackupTimestamp(new Date());
    try {
      const doc = store.getDocument(LEGACY_URI);
      assert.ok(doc);
      assert.equal(doc.content, LEGACY_CONTENT);
      assert.equal(doc.sourceId, 'default', '迁移后旧文档归属 default source');
      assert.equal(doc.project, '');
      assert.equal(store.getSections(LEGACY_URI), null);
    } finally {
      store.close();
    }

    const backups = backupNames(dir);
    assert.equal(backups.length, 1, `旧库应恰好产生 1 个备份，实际: ${JSON.stringify(backups)}`);
    const backupName = backups[0] as string;
    assert.match(backupName, /^index\.db\.bak-\d{14}$/, '备份命名应为 <db>.bak-<UTC yyyyMMddHHmmss>');
    const stamp = backupName.slice('index.db.bak-'.length);
    assert.ok(
      stamp >= stampBefore && stamp <= stampAfter,
      `备份时间戳应为当前 UTC 秒：${stamp}，期望窗口 ${stampBefore}~${stampAfter}`,
    );

    const backupFile = path.join(dir, backupName);
    assert.ok(readFileSync(backupFile).equals(beforeBytes), '备份应与迁移前 db 文件逐字节一致');

    const backup = new DatabaseSync(backupFile);
    try {
      assert.equal(userVersion(backup), 0, '备份必须是迁移前 v0，不能含迁移结果');
      assert.deepEqual(tableColumns(backup, 'documents'), OLD_DOCUMENTS_COLUMNS, '备份不得有 v2 新列');
      assert.deepEqual(tableColumns(backup, 'retrieval_log'), OLD_RETRIEVAL_LOG_COLUMNS, '备份不得有 v2 新列');
      const rows = backup.prepare('SELECT uri, content FROM documents ORDER BY uri').all() as Array<{
        uri: string;
        content: string;
      }>;
      assert.deepEqual(rows.map((row) => ({ ...row })), [{ uri: LEGACY_URI, content: LEGACY_CONTENT }]);
      assert.equal(countRows(backup, 'SELECT count(*) AS n FROM sections'), 1);
    } finally {
      backup.close();
    }

    const migrated = new DatabaseSync(dbFile);
    try {
      assert.equal(userVersion(migrated), 3, '主库应已迁移到 v3');
      assert.ok(tableColumns(migrated, 'documents').includes('source_id'));
      assert.ok(tableColumns(migrated, 'retrieval_log').includes('scopes_json'));
    } finally {
      migrated.close();
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('IndexStore：已是 v3 的库再次打开不新增备份', () => {
  const { dir, file: dbFile } = tempDb();
  try {
    createV0LegacyDb(dbFile);
    new IndexStore(dbFile).close();
    const first = backupNames(dir);
    assert.equal(first.length, 1, `首次迁移应产生 1 个备份，实际: ${JSON.stringify(first)}`);
    const firstBackup = path.join(dir, first[0] as string);
    const firstBytes = readFileSync(firstBackup);

    new IndexStore(dbFile).close();
    new IndexStore(dbFile).close();
    assert.deepEqual(backupNames(dir), first, 'v3 再打开不应新增备份');
    assert.ok(readFileSync(firstBackup).equals(firstBytes), '既有备份不应被改写');
  } finally {
    cleanupTempDir(dir);
  }
});

test('IndexStore：新建空库不产生备份', () => {
  const { dir, file: dbFile } = tempDb();
  try {
    assert.equal(existsSync(dbFile), false, '临时目录里应还没有 db 文件');
    new IndexStore(dbFile).close();
    assert.deepEqual(backupNames(dir), [], '空库首次创建不应备份');

    const db = new DatabaseSync(dbFile);
    try {
      assert.equal(userVersion(db), 3);
    } finally {
      db.close();
    }
    new IndexStore(dbFile).close();
    assert.deepEqual(backupNames(dir), [], 'v2 空库再次打开不应备份');
  } finally {
    cleanupTempDir(dir);
  }
});

test('formatBackupTimestamp：UTC yyyyMMddHHmmss 定宽，字典序与时间序一致', () => {
  assert.equal(formatBackupTimestamp(new Date(Date.UTC(2026, 11, 7, 3, 4, 5))), '20261207030405');
  assert.equal(formatBackupTimestamp(new Date(Date.UTC(2026, 0, 1, 0, 0, 0))), '20260101000000');
  const early = formatBackupTimestamp(new Date('2026-12-07T11:23:58Z'));
  const later = formatBackupTimestamp(new Date('2026-12-07T11:23:59Z'));
  assert.equal(early, '20261207112358');
  assert.equal(later, '20261207112359');
  assert.ok(early < later, '定宽字典序应等于时间序');
});

test('IndexStore：同一秒已有备份时追加序号，不覆盖旧备份', () => {
  const { dir, file: dbFile } = tempDb();
  try {
    createV0LegacyDb(dbFile);
    const fixed = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    const stamp = formatBackupTimestamp(fixed);
    const sentinel = `${dbFile}.bak-${stamp}`;
    writeFileSync(sentinel, 'sentinel-must-survive');

    const store = new IndexStore(dbFile, { now: () => fixed });
    try {
      assert.equal(store.getDocument(LEGACY_URI)?.content, LEGACY_CONTENT);
    } finally {
      store.close();
    }

    const expected = [`index.db.bak-${stamp}`, `index.db.bak-${stamp}-2`];
    assert.deepEqual(backupNames(dir), expected, '同秒冲突应追加 -2 序号');
    assert.equal(readFileSync(sentinel, 'utf8'), 'sentinel-must-survive', '既有备份不得被覆盖');

    const second = new DatabaseSync(path.join(dir, expected[1] as string));
    try {
      assert.equal(userVersion(second), 0);
      assert.equal(countRows(second, 'SELECT count(*) AS n FROM documents'), 1);
    } finally {
      second.close();
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('IndexStore：备份失败 fail fast，不迁移旧库且不留下半成品备份', () => {
  const { dir, file: dbFile } = tempDb();
  try {
    createV0LegacyDb(dbFile);
    const beforeBytes = readFileSync(dbFile);
    const fixed = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    assert.throws(
      () => new IndexStore(dbFile, {
        now: () => fixed,
        copyFile: () => { throw new Error('mock 备份复制失败'); },
      }),
      /mock 备份复制失败/,
    );
    assert.deepEqual(backupNames(dir), [], '复制失败时不得留下半成品备份');

    const db = new DatabaseSync(dbFile);
    try {
      assert.equal(userVersion(db), 0, '备份失败必须中止迁移，user_version 不得变成 2');
      assert.deepEqual(tableColumns(db, 'documents'), OLD_DOCUMENTS_COLUMNS, '旧表结构必须原样保留');
      assert.equal(countRows(db, 'SELECT count(*) AS n FROM documents'), 1);
    } finally {
      db.close();
    }
    assert.ok(readFileSync(dbFile).equals(beforeBytes), '备份失败不得改写 db 文件');
  } finally {
    cleanupTempDir(dir);
  }
});

test('IndexStore：WAL 旧库先 checkpoint 再备份，备份包含仍在 -wal 的已提交数据', () => {
  const { dir, file: dbFile } = tempDb();
  try {
    const childFile = path.join(dir, 'wal-crash-writer.mjs');
    writeFileSync(childFile, walCrashWriterSource());
    const child = spawnSync(process.execPath, [childFile, dbFile], { encoding: 'utf8' });
    assert.equal(child.status, 0, `WAL 旧库构造子进程失败: ${child.stderr}`);

    const walFile = `${dbFile}-wal`;
    assert.ok(existsSync(walFile), '模拟崩溃应留下 -wal 文件');
    assert.ok(statSync(walFile).size > 0, '-wal 应含未 checkpoint 的已提交页');
    const staleMain = readFileSync(dbFile);
    assert.equal(
      staleMain.toString('utf8').includes(LEGACY_URI),
      false,
      '崩溃后的主文件应是 stale 快照（旧文档只在 -wal 里）',
    );

    const store = new IndexStore(dbFile);
    try {
      assert.equal(store.getDocument(LEGACY_URI)?.content, LEGACY_CONTENT);
    } finally {
      store.close();
    }

    const backups = backupNames(dir);
    assert.equal(backups.length, 1, `WAL 旧库应恰好产生 1 个备份，实际: ${JSON.stringify(backups)}`);
    const backupFile = path.join(dir, backups[0] as string);
    assert.equal(existsSync(`${backupFile}-wal`), false, '备份应是自洽单文件，不应带入 -wal');

    const backup = new DatabaseSync(backupFile);
    try {
      assert.equal(userVersion(backup), 0, '备份必须是迁移前 v0');
      assert.deepEqual(tableColumns(backup, 'documents'), OLD_DOCUMENTS_COLUMNS);
      const rows = backup.prepare('SELECT uri, content FROM documents ORDER BY uri').all() as Array<{
        uri: string;
        content: string;
      }>;
      assert.deepEqual(
        rows.map((row) => ({ ...row })),
        [{ uri: LEGACY_URI, content: LEGACY_CONTENT }],
        'checkpoint 后的备份必须包含 -wal 里的旧数据',
      );
    } finally {
      backup.close();
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('v2 migration rollback, retry and offline restore retain feedback and logs', () => {
  const { dir, file } = tempDb();
  try {
    createV0LegacyDb(file);
    const old = new DatabaseSync(file);
    old.exec(`
      ALTER TABLE documents ADD COLUMN source_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE documents ADD COLUMN project TEXT NOT NULL DEFAULT '';
      INSERT INTO feedback(query_id,used_json,negative,created_at) VALUES(1,'[]',0,1);
      CREATE TABLE sections_v3(block_migration);
      PRAGMA user_version = 2;
    `);
    old.close();
    assert.throws(() => new IndexStore(file), /sections_v3/);
    const retry = new DatabaseSync(file);
    assert.equal(userVersion(retry), 2);
    assert.equal(countRows(retry, 'SELECT count(*) AS n FROM documents'), 1);
    retry.exec('DROP TABLE sections_v3');
    retry.close();
    const next = new IndexStore(file);
    try {
      assert.equal(next.getSections(LEGACY_URI), null);
      assert.equal(next.feedbackCounts().count, 1);
      assert.equal(next.retrievalStats().count, 1);
    } finally { next.close(); }
    const restored = path.join(dir, 'restore.db');
    writeFileSync(restored, readFileSync(path.join(dir, backupNames(dir).sort().at(-1)!)));
    const previous = new DatabaseSync(restored, { readOnly: true });
    try {
      assert.equal(userVersion(previous), 2);
      assert.equal(previous.prepare('SELECT content FROM documents WHERE uri=?').get(LEGACY_URI)?.content, LEGACY_CONTENT);
      for (const table of ['retrieval_log', 'feedback']) assert.equal(countRows(previous, 'SELECT count(*) AS n FROM ' + table), 1);
    } finally { previous.close(); }
  } finally { cleanupTempDir(dir); }
});
