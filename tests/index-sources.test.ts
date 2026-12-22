import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { buildIndex } from '../src/index/build.js';
import { IndexStore } from '../src/index/store.js';
import type { KbClient, KbDoc, KbFileRef, KbSection } from '../src/types.js';

const DOC_A = `# A 文档

## 目标

A 正文。

## 补充

A 补充。
`;

const DOC_B = `# B 文档

## 目标

B 正文。
`;

const DOC_C = `# C 文档

## 目标

C 正文。
`;

/** M1.1 旧版 schema（documents 无 source_id/project，retrieval_log 无 project/scopes_json）。 */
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

interface FakeOptions {
  files: KbFileRef[];
  contents: Map<string, string>;
}

function fakeClient(options: FakeOptions): KbClient & { readCalls: string[]; listCalls: number } {
  const state = {
    files: options.files.map((file) => ({ ...file })),
    contents: options.contents,
    readCalls: [] as string[],
    listCalls: 0,
  };
  return {
    get readCalls() { return state.readCalls; },
    get listCalls() { return state.listCalls; },
    async find(_query, findOptions): Promise<KbDoc[]> {
      return state.files.slice(0, findOptions.limit).map((file, index) => ({
        uri: file.uri,
        score: 0.9 - index * 0.1,
      }));
    },
    async listFiles() {
      state.listCalls += 1;
      return state.files.map((file) => ({ ...file }));
    },
    async readContent(uri: string) {
      state.readCalls.push(uri);
      const content = state.contents.get(uri);
      if (content === undefined) throw new Error(`missing ${uri}`);
      return content;
    },
  };
}

function file(uri: string, content: string, modTime = '2026-12-05T00:00:00Z'): KbFileRef {
  return { uri, modTime, size: content.length };
}

function sectionsFor(uri: string, heading = '目标', text = '正文'): KbSection[] {
  return [{ uri, heading, level: 2, text }];
}

function tempDb(): { dir: string; file: string } {
  const dir = makeTempDir('synaptex-index-sources-');
  return { dir, file: path.join(dir, 'index.db') };
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  return Number(row.user_version);
}

// ---- schema 与迁移 ----

test('IndexStore：新库直接 v3 schema + idx_documents_source', () => {
  const { dir, file: dbFile } = tempDb();
  const store = new IndexStore(dbFile);
  store.close();
  const db = new DatabaseSync(dbFile);
  try {
    assert.equal(userVersion(db), 3);
    assert.ok(tableColumns(db, 'documents').includes('source_id'));
    assert.ok(tableColumns(db, 'documents').includes('project'));
    assert.ok(tableColumns(db, 'retrieval_log').includes('project'));
    assert.ok(tableColumns(db, 'retrieval_log').includes('scopes_json'));
    const indexes = db.prepare('PRAGMA index_list(documents)').all() as Array<{ name: string }>;
    assert.ok(indexes.some((item) => item.name === 'idx_documents_source'));
  } finally {
    db.close();
    cleanupTempDir(dir);
  }
});

test('IndexStore：旧库迁移补列，旧文档 source_id=default，迁移幂等', () => {
  const { dir, file: dbFile } = tempDb();
  const old = new DatabaseSync(dbFile);
  old.exec(OLD_SCHEMA);
  old.prepare(
    'INSERT INTO documents(uri, content_hash, mod_time, size, content, fetched_at) VALUES(?, ?, ?, ?, ?, ?)',
  ).run('viking://kb/old.md', 'hash-old', '2026-01-01T00:00:00Z', 7, '# old\n', 1);
  old.prepare('INSERT INTO sections(uri, ord, heading, level, text) VALUES(?, ?, ?, ?, ?)')
    .run('viking://kb/old.md', 0, '旧章节', 1, '旧正文');
  old.prepare('INSERT INTO retrieval_log(query, results_json, latency_ms, degraded, created_at) VALUES(?, ?, ?, ?, ?)')
    .run('旧查询', '[]', 5, 0, 1);
  old.exec('PRAGMA user_version = 1');
  old.close();

  const store = new IndexStore(dbFile);
  try {
    const doc = store.getDocument('viking://kb/old.md');
    assert.ok(doc);
    assert.equal(doc.sourceId, 'default');
    assert.equal(doc.project, '');
    assert.equal(doc.content, '# old\n');
    assert.equal(store.getSections('viking://kb/old.md'), null);
    assert.deepEqual(store.countsBySource(), [{ sourceId: 'default', documents: 1, sections: 1 }]);
  } finally {
    store.close();
  }

  const db = new DatabaseSync(dbFile);
  try {
    assert.equal(userVersion(db), 3);
    assert.ok(tableColumns(db, 'documents').includes('source_id'));
    assert.ok(tableColumns(db, 'retrieval_log').includes('scopes_json'));
    const row = db.prepare('SELECT source_id, project FROM documents WHERE uri = ?')
      .get('viking://kb/old.md') as { source_id: string; project: string };
    assert.equal(row.source_id, 'default');
    assert.equal(row.project, '');
    const log = db.prepare('SELECT project, scopes_json FROM retrieval_log').get() as {
      project: string | null;
      scopes_json: string | null;
    };
    assert.equal(log.project, null);
    assert.equal(log.scopes_json, null);
  } finally {
    db.close();
  }

  // 再打开一次：迁移幂等，旧数据仍在。
  const reopened = new IndexStore(dbFile);
  try {
    assert.equal(reopened.counts().documents, 1);
  } finally {
    reopened.close();
    cleanupTempDir(dir);
  }
});

test('retrieval_log：旧调用兼容，新调用写 project/scopes_json', () => {
  const { dir, file: dbFile } = tempDb();
  const store = new IndexStore(dbFile);
  try {
    const first = store.logRetrieval('q1', '[]', 3, false);
    assert.ok(first >= 1);
    store.logRetrieval('q2', '[]', 4, true, { project: 'p1', scopes: ['global'] });
    store.logRetrieval('q3', '[]', 5, false, { project: 'p1', scopes: [] });
  } finally {
    store.close();
  }
  const db = new DatabaseSync(dbFile);
  try {
    const rows = (db.prepare(
      'SELECT query, project, scopes_json, degraded FROM retrieval_log ORDER BY id',
    ).all() as Array<{ query: string; project: string | null; scopes_json: string | null; degraded: number }>)
      .map((row) => ({ ...row }));
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0], { query: 'q1', project: null, scopes_json: null, degraded: 0 });
    assert.deepEqual(rows[1], { query: 'q2', project: 'p1', scopes_json: '["global"]', degraded: 1 });
    assert.deepEqual(rows[2], { query: 'q3', project: 'p1', scopes_json: null, degraded: 0 });
  } finally {
    db.close();
    cleanupTempDir(dir);
  }
});

// ---- 多 source 读写隔离 ----

test('IndexStore：两 source upsert/get/list/countsBySource 互不干扰', () => {
  const { dir, file: dbFile } = tempDb();
  const store = new IndexStore(dbFile);
  try {
    store.upsertDocument('viking://ka/a.md', 'h1', null, 1, '# a', sectionsFor('viking://ka/a.md'), 'a', 'p1');
    store.upsertDocument('viking://kb/b.md', 'h2', null, 1, '# b', sectionsFor('viking://kb/b.md'), 'b', 'p2');
    assert.deepEqual(store.listDocumentUris('a'), ['viking://ka/a.md']);
    assert.deepEqual(store.listDocumentUris('b'), ['viking://kb/b.md']);
    assert.deepEqual(store.listDocumentUris(), ['viking://ka/a.md', 'viking://kb/b.md']);
    assert.equal(store.getDocument('viking://ka/a.md')?.sourceId, 'a');
    assert.equal(store.getDocument('viking://ka/a.md')?.project, 'p1');
    assert.equal(store.getDocument('viking://kb/b.md')?.sourceId, 'b');
    assert.deepEqual(store.countsBySource(), [
      { sourceId: 'a', documents: 1, sections: 1 },
      { sourceId: 'b', documents: 1, sections: 1 },
    ]);
    assert.deepEqual(store.counts(), { documents: 2, sections: 2 });
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('IndexStore：touchOwnership 仅允许同源更新项目', () => {
  const { dir, file: dbFile } = tempDb();
  const store = new IndexStore(dbFile);
  try {
    store.upsertDocument('viking://ka/a.md', 'h1', null, 1, '# a', sectionsFor('viking://ka/a.md'), 'a', 'p1');
    assert.equal(store.touchOwnership('viking://ka/a.md', 'b', 'p2'), false);
    assert.equal(store.touchOwnership('viking://ka/a.md', 'a', 'p2'), true);
    const doc = store.getDocument('viking://ka/a.md');
    assert.equal(doc?.sourceId, 'a');
    assert.equal(doc?.project, 'p2');
    assert.equal(doc?.content, '# a');
    assert.equal(store.touchOwnership('viking://kb/missing.md', 'b', 'p2'), false);
    assert.equal(store.getSections('viking://ka/a.md')?.length, 1);
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('IndexStore：deleteMissing 按 source 只删本 source，sections 级联', () => {
  const { dir, file: dbFile } = tempDb();
  const store = new IndexStore(dbFile);
  try {
    store.upsertDocument('viking://ka/a1.md', 'h1', null, 1, '# a1', sectionsFor('viking://ka/a1.md'), 'a', 'p1');
    store.upsertDocument('viking://ka/a2.md', 'h2', null, 1, '# a2', sectionsFor('viking://ka/a2.md'), 'a', 'p1');
    store.upsertDocument('viking://kb/b1.md', 'h3', null, 1, '# b1', sectionsFor('viking://kb/b1.md'), 'b', 'p2');

    const removed = store.deleteMissing(new Set(['viking://ka/a2.md']), 'a');
    assert.equal(removed, 1);
    assert.deepEqual(store.listDocumentUris('a'), ['viking://ka/a2.md']);
    assert.deepEqual(store.listDocumentUris('b'), ['viking://kb/b1.md']);
    assert.equal(store.getSections('viking://ka/a1.md'), null);
    assert.ok(store.getSections('viking://ka/a2.md'));
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('IndexStore：deleteMissing 不带 source 时保持旧行为（全库）', () => {
  const { dir, file: dbFile } = tempDb();
  const store = new IndexStore(dbFile);
  try {
    store.upsertDocument('viking://ka/a1.md', 'h1', null, 1, '# a1', sectionsFor('viking://ka/a1.md'), 'a', 'p1');
    store.upsertDocument('viking://kb/b1.md', 'h2', null, 1, '# b1', sectionsFor('viking://kb/b1.md'), 'b', 'p2');
    const removed = store.deleteMissing(new Set(['viking://ka/a1.md']));
    assert.equal(removed, 1);
    assert.deepEqual(store.listDocumentUris(), ['viking://ka/a1.md']);
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('IndexStore：deleteSourcesNotIn 清理未配置 source，空列表 no-op', () => {
  const { dir, file: dbFile } = tempDb();
  const store = new IndexStore(dbFile);
  try {
    store.upsertDocument('viking://ka/a.md', 'h1', null, 1, '# a', sectionsFor('viking://ka/a.md'), 'a', 'p1');
    store.upsertDocument('viking://kb/b.md', 'h2', null, 1, '# b', sectionsFor('viking://kb/b.md'), 'b', 'p2');
    store.upsertDocument('viking://kc/c.md', 'h3', null, 1, '# c', sectionsFor('viking://kc/c.md'), 'c', 'p3');
    assert.equal(store.deleteSourcesNotIn([]), 0);
    assert.equal(store.counts().documents, 3);
    assert.equal(store.deleteSourcesNotIn(['a', 'b']), 1);
    assert.deepEqual(store.listDocumentUris(), ['viking://ka/a.md', 'viking://kb/b.md']);
    assert.deepEqual(store.countsBySource().map((item) => item.sourceId), ['a', 'b']);
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

// ---- buildIndex：多 source 增量 / 归属接管 / 隔离 ----

test('buildIndex：默认 sourceId=default/project 为空，结果带 sourceId', async () => {
  const { dir, file: dbFile } = tempDb();
  const files = [file('viking://kb/A.md', DOC_A)];
  const store = new IndexStore(dbFile);
  try {
    const result = await buildIndex(fakeClient({ files, contents: new Map([['viking://kb/A.md', DOC_A]]) }), store);
    assert.equal(result.sourceId, 'default');
    assert.equal(result.documents, 1);
    assert.equal(result.sections, 2);
    const doc = store.getDocument('viking://kb/A.md');
    assert.equal(doc?.sourceId, 'default');
    assert.equal(doc?.project, '');
    assert.deepEqual(store.countsBySource(), [{ sourceId: 'default', documents: 1, sections: 2 }]);
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('buildIndex：相同元数据跨源重读，同源可按 hash 跳过', async () => {
  const { dir, file: dbFile } = tempDb();
  const uri = 'viking://kb/A.md';
  const files = [file(uri, DOC_A)];
  const contents = new Map([[uri, DOC_A]]);
  const store = new IndexStore(dbFile);
  try {
    const first = await buildIndex(fakeClient({ files, contents }), store, { sourceId: 'a', project: 'p1' });
    assert.equal(first.indexed, 1);
    assert.equal(store.getDocument(uri, 'a')?.sourceId, 'a');

    // modTime/size 未变：完全 skip，不读正文；归属从 a/p1 接管到 b/p2。
    const sameClient = fakeClient({ files, contents });
    const second = await buildIndex(sameClient, store, { sourceId: 'b', project: 'p2' });
    assert.equal(second.skipped, 0);
    assert.equal(second.indexed, 1);
    assert.equal(sameClient.readCalls.length, 1);
    assert.equal(store.getDocument(uri, 'b')?.sourceId, 'b');
    assert.equal(store.getDocument(uri, 'b')?.project, 'p2');

    // size 变化触发读正文，但 contentHash 未变：仍 skip；归属再接管回 a/p1。
    const changedFile: KbFileRef = { uri, modTime: '2026-12-05T01:00:00Z', size: DOC_A.length + 5 };
    const hashClient = fakeClient({ files: [changedFile], contents });
    const third = await buildIndex(hashClient, store, { sourceId: 'a', project: 'p1' });
    assert.equal(third.skipped, 1);
    assert.equal(hashClient.readCalls.length, 1);
    assert.equal(store.getDocument(uri, 'a')?.sourceId, 'a');
    assert.equal(store.getDocument(uri, 'a')?.project, 'p1');
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('buildIndex：多 source 逐 source 计数，deleteMissing 不误删其他 source', async () => {
  const { dir, file: dbFile } = tempDb();
  const uriA = 'viking://ka/A.md';
  const uriB = 'viking://kb/B.md';
  const store = new IndexStore(dbFile);
  try {
    const first = await buildIndex(
      fakeClient({ files: [file(uriA, DOC_A)], contents: new Map([[uriA, DOC_A]]) }),
      store,
      { sourceId: 'a', project: 'p1' },
    );
    assert.equal(first.sourceId, 'a');
    assert.equal(first.documents, 1);
    assert.equal(first.sections, 2);

    const second = await buildIndex(
      fakeClient({ files: [file(uriB, DOC_B)], contents: new Map([[uriB, DOC_B]]) }),
      store,
      { sourceId: 'b', project: 'p2' },
    );
    assert.equal(second.sourceId, 'b');
    assert.equal(second.documents, 1);
    assert.equal(second.sections, 1);
    assert.equal(second.removed, 0);
    assert.deepEqual(store.listDocumentUris('a'), [uriA]);
    assert.deepEqual(store.listDocumentUris('b'), [uriB]);
    assert.equal(store.counts().documents, 2);

    // b 的文档消失：只删 b，a 保留。
    const third = await buildIndex(
      fakeClient({ files: [], contents: new Map() }),
      store,
      { sourceId: 'b', project: 'p2' },
    );
    assert.equal(third.removed, 1);
    assert.deepEqual(store.listDocumentUris('a'), [uriA]);
    assert.deepEqual(store.listDocumentUris('b'), []);
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('buildIndex：改配置后新 source 独立建行', async () => {
  const { dir, file: dbFile } = tempDb();
  const uri = 'viking://kb/A.md';
  const files = [file(uri, DOC_A)];
  const contents = new Map([[uri, DOC_A]]);
  const store = new IndexStore(dbFile);
  try {
    await buildIndex(fakeClient({ files, contents }), store);
    assert.deepEqual(store.countsBySource().map((item) => item.sourceId), ['default']);
    const migrated = await buildIndex(fakeClient({ files, contents }), store, { sourceId: 'mlbb', project: 'mltrunk' });
    assert.equal(migrated.skipped, 0);
    assert.equal(migrated.indexed, 1);
    assert.deepEqual(store.countsBySource().map(row => row.sourceId), ['default','mlbb']);
    assert.equal(store.getDocument(uri, 'mlbb')?.project, 'mltrunk');
    assert.equal(store.counts().documents, 2);
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('buildIndex：多 source 下旧单 source 文档未被 prune（prune 由 CLI 显式调用）', async () => {
  const { dir, file: dbFile } = tempDb();
  const store = new IndexStore(dbFile);
  try {
    const uriOld = 'viking://kb/old.md';
    await buildIndex(
      fakeClient({ files: [file(uriOld, DOC_C)], contents: new Map([[uriOld, DOC_C]]) }),
      store,
    );
    const uriNew = 'viking://ka/new.md';
    await buildIndex(
      fakeClient({ files: [file(uriNew, DOC_A)], contents: new Map([[uriNew, DOC_A]]) }),
      store,
      { sourceId: 'mlbb', project: 'mltrunk' },
    );
    // buildIndex 只清本 source；旧 default 仍在，直到 prune。
    assert.deepEqual(store.countsBySource().map((item) => item.sourceId), ['default', 'mlbb']);
    assert.equal(store.deleteSourcesNotIn(['mlbb']), 1);
    assert.deepEqual(store.countsBySource().map((item) => item.sourceId), ['mlbb']);
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});
