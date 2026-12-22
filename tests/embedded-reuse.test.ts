import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { IndexStore } from '../src/index/store.js';
import { documentVersion } from '../src/kb/pointer.js';
import { parseSections } from '../src/kb/section.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const uri = 'markdown://workspace/guide.md';

function unit(n: number) {
  const vector = new Float32Array(1024);
  vector[n] = 1;
  return vector;
}

function fixture(t: TestContext) {
  const dir = makeTempDir('embedded-reuse-');
  const file = path.join(dir, 'index.db');
  const store = new IndexStore(file);
  const index = store.embedded;
  t.after(() => {
    store.close();
    cleanupTempDir(dir);
  });
  const write = (text: string, origin = 'root') =>
    store.syncMarkdownDocument(uri, documentVersion(text), '123', Buffer.byteLength(text),
      text, parseSections(uri, text), 'workspace', '', origin);
  const missing = () => index.missing('workspace', 'root', 100);
  const fill = () => index.save(missing().map((part, i) => ({ ...part, vector: unit(i) })));
  return { file, store, index, write, missing, fill };
}

test('工作区插入章节并修改长章节末尾，只需计算新增章节和变化窗口，指针随正文更新', t => {
  const { store, index, write, missing, fill } = fixture(t);
  const original = '# 标题\n## 同名\n不变\n## 同名\n' + 'a'.repeat(768) + 'b';
  assert.equal(store.getDocumentFingerprint(uri, 'workspace'), undefined);
  write(original);
  assert.deepEqual({ ...store.getDocumentFingerprint(uri, 'workspace') }, {
    origin: 'root', contentHash: documentVersion(original), modTime: '123', size: Buffer.byteLength(original),
  });
  assert.equal(missing().length, 3);
  fill();
  const oldId = index.search('workspace', 'root', '', unit(1))[0]!.sectionId;
  write(original.replace('# 标题', '# 标题\n## 插入\n开头').slice(0, -1) + 'c');
  assert.deepEqual(missing().map(p => p.text), ['guide.md 标题 插入\n开头', 'guide.md 标题 同名\n' + 'a'.repeat(128) + 'c']);
  const sections = store.getSections(uri, 'workspace', 'root')!;
  const hit = index.search('workspace', 'root', '', unit(1))[0]!;
  assert.equal(hit.similarity, 1);
  assert.notEqual(hit.sectionId, oldId);
  assert.equal(hit.sectionId, sections[2]!.sectionId);
  assert.equal(index.search('workspace', 'root', '插入')[0]!.sectionId, sections[0]!.sectionId);
});

test('标题或来源改变要重算，切回原文不保留历史，迟到的向量不能写回', t => {
  const { index, write, missing, fill } = fixture(t);
  const original = '# 标题\n## 章节\n原文';
  write(original);
  const old = missing()[0]!;
  fill();
  write(original.replace('标题', '改标题'));
  assert.equal(missing().length, 1);
  write(original);
  index.save([{ ...old, vector: unit(1) }]);
  assert.equal(missing().length, 1);
  fill();
  write(original.replace('章节', '改章节'));
  assert.equal(missing().length, 1);
  fill();
  write(original.replace('章节', '改章节'), 'other');
  assert.equal(index.missing('workspace', 'other', 10).length, 1);
  assert.deepEqual(index.search('workspace', 'root', '原文'), []);
});

test('工作区派生索引写入失败，正文、全文和向量一起回滚', t => {
  const { file, store, index, write, fill } = fixture(t);
  write('## 旧正文');
  fill();
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TRIGGER inject_error BEFORE INSERT ON embedded_parts BEGIN SELECT RAISE(ABORT,'simulate failed insert'); END;");
    assert.throws(() => write('## 新正文'), /simulate failed insert/);
    assert.equal(store.getDocument(uri, 'workspace')?.content, '## 旧正文');
    assert.equal(index.search('workspace', 'root', '旧正文').length, 1);
    assert.equal(index.search('workspace', 'root', '', unit(0))[0]!.similarity, 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
