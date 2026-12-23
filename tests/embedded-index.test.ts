import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { EmbeddedIndex } from '../src/index/embedded.js';
import { IndexStore } from '../src/index/store.js';
import { documentVersion } from '../src/kb/pointer.js';
import { parseSections } from '../src/kb/section.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const uri = 'markdown://a/guide/%E4%B8%AD%E6%96%87.md';

function fixture(t: TestContext) {
  const dir = makeTempDir('embedded-index-');
  const file = path.join(dir, 'index.db');
  const store = new IndexStore(file);
  const db = new DatabaseSync(file);
  const index = new EmbeddedIndex(db);
  t.after(() => {
    db.close();
    store.close();
    cleanupTempDir(dir);
  });
  const write = (content: string, id = 'a', resource = uri, origin = id, hash = documentVersion(content)) =>
    store.upsertDocument(resource, hash, null, content.length, content, parseSections(resource, content), id, id, origin);
  return { file, store, db, index, write };
}

function unit(i: number) {
  const result = new Float32Array(1024);
  result[i] = 1;
  return result;
}

test('仅 sync 建表，旧库查询不改库，旧解析版本不派生', t => {
  const { db, index, write } = fixture(t);
  write('## 过期', 'a', uri, 'a', 'sections-v1:old');
  assert.deepEqual(index.search('a', 'a', '过期', unit(0)), []);
  assert.deepEqual(index.missing('a', 'a', 1), []);
  assert.equal(index.hasVectors('a', 'a'), false);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name LIKE 'embedded_%'").get(), undefined);
  index.sync('a', 'a');
  assert.deepEqual(index.search('a', 'a', '过期'), []);
  assert.deepEqual(index.missing('a', 'a', 1), []);
});

test('文件名、标题、正文分列检索，重名章节指针可展开，片段按 768/128 重叠补齐', t => {
  const { index, store, write } = fixture(t);
  const text = 'A'.repeat(640) + 'B'.repeat(128) + 'C';
  write('# 文档标题\n## 同名\n' + text + '\n## 同名\nReader.sync()');
  index.sync('a', 'a');
  assert.equal(index.search('a', 'a', '中文').length, 2);
  const hit = index.search('a', 'a', 'Reader.sync');
  assert.equal(hit.length, 1);
  assert.equal(hit[0]!.sectionId, store.getSections(uri, 'a', 'a')![1]!.sectionId);
  assert.equal(hit[0]!.score, 1);
  assert.equal(index.missing('a', 'a', -1).length, 0);
  const items = index.missing('a', 'a', 2);
  assert.equal(items[0]!.text, '中文.md 文档标题 同名\n' + text.slice(0, 768));
  assert.equal(items[1]!.text, '中文.md 文档标题 同名\n' + text.slice(640));
  assert.deepEqual(items.map(p => p.chunk), [0, 1]);
  index.save([{ ...items[0]!, vector: unit(0) }]);
  index.sync('a', 'a');
  const remaining = index.missing('a', 'a', 10);
  assert.equal(remaining.length, 2);
  assert.deepEqual(remaining[0], items[1]);
});

test('分片最大内积、单路和双路 RRF，重开连接后仍可搜', t => {
  const { index, file, write } = fixture(t);
  write('## 共同词\n' + '段落'.repeat(400) + '\n## 对照\n共同词');
  index.sync('a', 'a');
  const [a, b, c] = index.missing('a', 'a', 8);
  index.save([a!, b!, c!].map((p, i) => ({ ...p, vector: unit(i) })));
  const db = new DatabaseSync(file);
  try {
    const read = new EmbeddedIndex(db);
    assert.equal(read.hasVectors('a', 'a'), true);
    assert.equal(read.missing('a', 'a', 8).length, 0);
    const lexical = read.search('a', 'a', '共同词');
    assert.equal(lexical[0]!.sectionId, a!.sectionId);
    assert.equal(lexical[1]!.score, 21 / 22);
    const vector = read.search('a', 'a', '不相关', unit(1));
    assert.equal(vector.length, 2);
    assert.equal(vector[0]!.similarity, 1);
    assert.equal(vector[0]!.sectionId, a!.sectionId);
    const hybrid = read.search('a', 'a', '共同词', unit(2));
    assert.equal(hybrid.length, 2);
    assert.equal(hybrid[0]!.sectionId, c!.sectionId);
    assert.equal(hybrid[0]!.score, 0.5 + 10.5 / 22);
    assert.equal(hybrid[1]!.score, hybrid[0]!.score);
  } finally {
    db.close();
  }
});

test('双路保留融合前二，再补足语义前二，名次分数仍单调', t => {
  const { index, write } = fixture(t);
  for (let i = 0; i < 8; i++) write(i < 2 ? '## 另一种表述' : '## 重复关键词', 'a', 'markdown://a/' + i + '.md');
  index.sync('a', 'a');
  index.save(index.missing('a', 'a', 8).map((p, i) => ({ ...p, vector: unit(i) })));
  const result = index.search('a', 'a', '重复关键词', Float32Array.from(unit(0), (v,i) => i === 1 ? 0.5 : v));
  assert.deepEqual(result.slice(0, 4).map(x => x.uri), [2, 3, 0, 1].map(i => 'markdown://a/' + i + '.md'));
  assert.ok(result.every((hit, i) => !i || result[i-1]!.score >= hit.score));
});

test('其他源大量同名命中不能挤掉本源，按来源和根地址隔离，最多 50 条', t => {
  const { index, write } = fixture(t);
  for (let i = 0; i < 55; i++) write('## 大量命中', 'b', 'markdown://b/' + i + '.md');
  write('## 其它\n大量命中');
  index.sync('b', 'b');
  index.sync('a', 'a');
  index.save(index.missing('b', 'b', 99).map(p => ({ ...p, vector: unit(1) })));
  assert.equal(index.search('b', 'b', '大量命中').length, 50);
  assert.equal(index.search('b', 'b', '大量命中', unit(1)).length, 50);
  assert.equal(index.search('a', 'a', '大量命中', unit(1)).length, 1);
  assert.deepEqual(index.search('a', 'b', '大量命中', unit(1)), []);
  assert.equal(index.hasVectors('a', 'a'), false);
  assert.equal(index.hasVectors('b', 'a'), false);
  assert.deepEqual(index.missing('a', 'b', 1), []);
});

test('主库更新、换源和删除均级联清理，旧批次不可覆盖新数据，缓存跨连接失效', t => {
  const { index, file, db, store, write } = fixture(t);
  write('## 库存');
  index.sync('a', 'a');
  const old = index.missing('a', 'a', 1)[0]!;
  assert.deepEqual(index.search('a', 'a', 'missing', unit(0)), []);
  const other = new DatabaseSync(file);
  try {
    new EmbeddedIndex(other).save([{ ...old, vector: unit(0) }]);
  } finally {
    other.close();
  }
  assert.equal(index.search('a', 'a', 'missing', unit(0)).length, 1);
  write('## 配送', 'a', uri, 'other');
  assert.deepEqual(index.search('a', 'a', '库存', unit(0)), []);
  index.sync('a', 'other');
  const current = index.missing('a', 'other', 1)[0]!;
  index.save([{ ...old, vector: unit(0) }, { ...current, sectionId: old.sectionId, vector: unit(0) }]);
  assert.equal(index.hasVectors('a', 'other'), false);
  assert.deepEqual(index.search('a', 'other', 'missing', unit(0)), []);
  index.save([{ ...current, vector: unit(1) }]);
  assert.equal(index.search('a', 'other', 'missing', unit(1))[0]!.similarity, 1);
  assert.equal(store.deleteSourcesNotIn(['b']), 1);
  assert.deepEqual(index.search('a', 'other', '配送', unit(1)), []);
  for (const table of ['embedded_sections', 'embedded_parts', 'embedded_fts']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()!.n, 0);
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('非法向量整批回滚，查询拒绝非有限输入', t => {
  const { index, write } = fixture(t);
  write('## a\n## b');
  index.sync('a', 'a');
  const [a, b] = index.missing('a', 'a', 2);
  const invalid = unit(0);
  invalid[4] = NaN;
  assert.throws(() => index.save([{ ...a!, vector: unit(1) }, { ...b!, vector: invalid }]), /1024/);
  assert.equal(index.missing('a', 'a', 2).length, 2);
  assert.throws(() => index.search('a', 'a', 'q', new Float32Array(1)), /1024/);
});

test('同连接主表删除同步清理全文和向量，未提交回滚后恢复缓存', t => {
  const { index, db, write } = fixture(t);
  db.exec('PRAGMA trusted_schema=OFF');
  write('## 主题');
  index.sync('a', 'a');
  index.save(index.missing('a', 'a', 1).map(p => ({ ...p, vector: unit(0) })));
  assert.equal(index.search('a', 'a', '主题', unit(0)).length, 1);
  db.exec('BEGIN; DELETE FROM documents');
  assert.deepEqual(index.search('a', 'a', '主题', unit(0)), []);
  db.exec('ROLLBACK');
  assert.equal(index.search('a', 'a', '主题', unit(0))[0]!.similarity, 1);
});

test('工作区各目录共用语义名次，过滤同 ID 旧目录和未选来源', t => {
  const { index, write } = fixture(t);
  const sources = [{ id: 'first', origin: 'old' }, { id: 'second', origin: 'new' }, { id: 'third', origin: 'other' }];
  for (const [i, { id, origin }] of sources.entries()) {
    write('# Chapter\nContent', id, 'markdown://' + id + '/guide.md', origin);
    index.sync(id, origin);
    index.save(index.missing(id, origin, 8).map(part => ({ ...part, vector: unit(i) })));
  }
  const ranked = index.searchSources(sources.slice(0, 2), 'unknown', unit(1));
  assert.deepEqual(ranked.map(row => row.uri), ['markdown://second/guide.md', 'markdown://first/guide.md']);
  assert.ok(ranked[0]!.score > ranked[1]!.score);
  const allowed = [{ id: 'first', origin: 'new' }, sources[1]!];
  for (const vector of [undefined, unit(0)]) {
    const hits = index.searchSources(allowed, 'Content', vector);
    assert.deepEqual(hits.map(row => row.uri), ['markdown://second/guide.md']);
  }
});
