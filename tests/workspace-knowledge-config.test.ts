import assert from 'node:assert/strict';
import { copyFileSync, linkSync, mkdirSync, readdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { MarkdownClient, MARKDOWN_URL } from '../src/kb/markdown.js';
import { matchesDocument, mayContainDocument, readKnowledgeConfig } from '../src/workspace/knowledge-config.js';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

function workspace(t: TestContext) {
  const root = makeTempDir('workspace-knowledge-config-');
  t.after(() => cleanupTempDir(root));
  const dir = path.join(root, '.synaptex');
  return { root, dir, file: path.join(dir, 'config.json') };
}

test('未配置的工作区只读检查，不产生数据库或配置目录；有效配置支持 BOM、默认排除列表', t => {
  const { root, dir, file } = workspace(t);
  assert.equal(readKnowledgeConfig(root), undefined);
  assert.deepEqual(readdirSync(root), []);
  mkdirSync(dir);
  assert.equal(readKnowledgeConfig(root), undefined);
  writeFileSync(file, '\ufeff{"version":1,"include":["**/*.md"]}');
  assert.deepEqual(readKnowledgeConfig(root), { version: 1, include: ['**/*.md'], exclude: [] });
  assert.deepEqual(readdirSync(dir), ['config.json']);
});

test('损坏配置、非法范围及超限配置显式报错', t => {
  const { root, dir, file } = workspace(t);
  mkdirSync(dir);
  for (const value of [
    null, {}, { version: 2, include: ['*.md'] }, { version: 1, include: [] },
    { version: 1, include: ['*.md'], exlude: ['secret.md'] },
    { version: 1, include: ['*.md'], exclude: ['../a.md'] },
    ...['', 'C:/x.md', '/docs/**', '\\\\server\\x', 'docs/../x.md', './x.md', 'a//*.md', '{1..9999999}.md',
      '!all.md', 'file.md\0', 'doc\\*.md', 'x.md:stream'].map(glob => ({ version: 1, include: [glob] })),
  ]) {
    writeFileSync(file, JSON.stringify(value));
    assert.throws(() => readKnowledgeConfig(root), /配置无效/);
  }
  writeFileSync(file, '{');
  assert.throws(() => readKnowledgeConfig(root), /UTF-8 JSON/);
  truncateSync(file, 65537);
  assert.throws(() => readKnowledgeConfig(root), /64 KiB/);
});

test('拒绝经目录链接、数据库和配置硬链接跨工作区访问', t => {
  const { root, dir } = workspace(t);
  const target = path.join(root, 'other');
  mkdirSync(target);
  symlinkSync(target, dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readKnowledgeConfig(root), /普通目录/);
  const other = workspace(t);
  mkdirSync(other.dir);
  writeFileSync(other.file, '{"version":1,"include":["*.md"]}');
  const alias = path.join(root, 'alias');
  symlinkSync(other.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readKnowledgeConfig(alias), /不能经过链接/);
  for (const name of ['config.json', 'index.db', 'index.db-wal', 'index.db-shm', 'index.db-journal']) {
    const local = workspace(t);
    mkdirSync(local.dir);
    if (name !== 'config.json') writeFileSync(local.file, '{"version":1,"include":["*.md"]}');
    const original = path.join(local.root, 'other');
    writeFileSync(original, '');
    linkSync(original, path.join(local.dir, name));
    assert.throws(() => readKnowledgeConfig(local.root), /无链接/);
  }
});

test('可见路径与范围匹配，Windows 同时限制绕过 exclude 的大小写变体', () => {
  const config = { version: 1 as const, include: ['**/*'], exclude: ['**/secret.md'] };
  assert.ok(matchesDocument(config, 'docs/start.md'));
  for (const relative of ['.synaptex', '.git', 'docs/node_modules', 'docs/..', '/docs']) {
    assert.equal(mayContainDocument(config, relative), false);
    assert.equal(matchesDocument(config, relative + '/start.md'), false);
  }
  assert.equal(matchesDocument(config, 'docs/secret.md'), false);
  if (process.platform === 'win32') assert.equal(matchesDocument(config, 'docs/SECRET.MD'), false);
});

test('枚举、单文件刷新、直接读取统一应用路径过滤，监听仅注册已校验且可能命中的目录', async t => {
  const { root, dir, file } = workspace(t);
  mkdirSync(dir);
  writeFileSync(file, JSON.stringify({
    version: 1, include: ['README.md', 'docs/**/*.md', 'pkg-?/docs/*.md'], exclude: ['**/Archive/**', '**/secret.md'],
  }));
  const config = readKnowledgeConfig(root)!;
  assert.ok(config.version === 1);
  const subdirs = ['docs', 'docs/参考', 'pkg-a', 'pkg-a/docs'];
  for (const name of [...subdirs, 'docs/Archive', 'pkg-a/docs/sub', 'src', '.private']) mkdirSync(path.join(root, name));
  const paths = ['README.md', 'docs/b.md', 'docs/参考/空 格#%.md', 'pkg-a/docs/b.md'];
  for (const file of [...paths, 'docs/Archive/a.md', 'docs/secret.md', 'src/x.md', 'pkg-a/docs/sub/x.md']) {
    writeFileSync(path.join(root, file), file);
  }
  symlinkSync(path.join(root, 'src'), path.join(root, 'docs', 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  linkSync(path.join(root, 'src', 'x.md'), path.join(root, 'docs', 'linked.md'));
  const kb = new MarkdownClient({ kbUri: root, id: 'local', baseUrl: MARKDOWN_URL },
    relative => matchesDocument(config, relative), relative => mayContainDocument(config, relative));
  const visited: string[] = [];
  const list = await kb.listFiles(undefined, absolute => visited.push(absolute));
  assert.deepEqual(visited.sort(), [root, ...subdirs.map(relative => path.join(root, relative))].sort());
  assert.equal(list.length, paths.length);
  for (const relative of paths) {
    const ref = await kb.fileRef(relative);
    assert.ok(ref);
    assert.deepEqual(ref, list.find(entry => entry.uri === ref.uri));
    assert.equal(await kb.readContent(ref.uri), relative);
  }
  for (const relative of ['docs/secret.md', 'src/x.md', 'docs/Archive/a.md', 'docs/missing.md', 'docs/absent/x.md',
    'docs/alias/x.md', 'docs/linked.md', 'docs/../src/x.md', 'docs/.private.md', 'docs/node_modules/x.md']) {
    assert.equal(await kb.fileRef(relative), undefined);
    await assert.rejects(kb.readContent('markdown://local/' + relative));
  }
});

test('本仓库只同步知识库成稿，扩大文档根目录时仍显式排除开发资料', t => {
  const { root, dir, file } = workspace(t);
  mkdirSync(dir);
  copyFileSync(path.join(WORKSPACE_ROOT, '.synaptex/config.json'), file);
  const config = readKnowledgeConfig(root)!;
  assert.ok(config.version === 1);
  assert.ok(matchesDocument(config, 'docs/knowledge/workspace-documents.md'));
  assert.ok(matchesDocument(config, 'docs/knowledge/topics/setup.md'));
  for (const other of ['README.md', 'docs/README.md', 'docs/plans.md', 'docs/development/testing-safety.md']) {
    assert.equal(matchesDocument(config, other), false, other);
  }
  const wider = { ...config, include: ['docs/**/*.md'] };
  assert.equal(mayContainDocument(wider, 'docs/development'), false);
  assert.equal(matchesDocument(wider, 'docs/development/plans/backlog.md'), false);
});

test('多个来源要求唯一 ID、严格路径与明确的收录范围', t => {
  const { dir, file } = workspace(t);
  mkdirSync(dir);
  const source = { id: 'guide', name: '指南', root: './Docs', include: ['**/*.md'] };
  const check = (sources: object[]) => {
    writeFileSync(file, JSON.stringify({ version: 2, sources }));
    return readKnowledgeConfig(path.dirname(dir));
  };
  assert.equal(check([source])?.version, 2);
  assert.throws(() => check([]), /配置无效/);
  for (const change of [{ id: 'Guide' }, { id: '../bad' }, { root: '../docs' }, { root: 'docs/../x' },
    { root: '.hidden' }, { root: 'foo\\bar' }, { root: 'node_modules/pkg' }, { include: [] }, { exclude: ['../**'] }]) {
    assert.throws(() => check([source, { ...source, id: 'other', ...change }]), /配置无效/);
  }
});
