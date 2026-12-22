import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { MARKDOWN_URL, MarkdownClient, validateMarkdownRoot } from '../src/kb/markdown.js';
import { sourceOrigin } from '../src/kb/pointer.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

function client(kbUri: string, id = 'local'): MarkdownClient {
  return new MarkdownClient({ baseUrl: MARKDOWN_URL, id, kbUri });
}

test('Markdown 配置仅检查本地目录形态，拒绝盘根、用户根、相对路径、UNC 与设备路径', () => {
  const root = path.parse(process.cwd()).root;
  const userRoot = process.platform === 'win32' ? 'Users' : 'home';
  for (const invalid of ['', '.', '../docs', 'viking://kb', root, path.join(root, userRoot),
    path.join(root, userRoot, 'alice'), 'D:books', '//computer/docs', '\\\\computer\\docs',
    '\\\\?\\C:\\docs', '\\\\.\\C:\\docs', root + 'null\0path']) {
    assert.ok(validateMarkdownRoot(invalid), invalid);
    assert.throws(() => client(invalid));
  }
  assert.equal(validateMarkdownRoot(path.join(root, userRoot, 'alice', '文档')), undefined);
});

test('Markdown 只枚举可见 .md，编码路径和源，提供稳定清单与 UTF-8 读取', async t => {
  const dir = makeTempDir('markdown-');
  t.after(() => cleanupTempDir(dir));
  const kb = client(dir, 'A /中');
  const prefix = 'markdown://A%20%2F%E4%B8%AD/';
  const content = '# 示例\n\n一段中文';
  mkdirSync(path.join(dir, '说明'));
  writeFileSync(path.join(dir, '说明', 'a #%.MD'), content);
  writeFileSync(path.join(dir, 'empty.md'), '');
  writeFileSync(path.join(dir, 'a.txt'), 'text');
  writeFileSync(path.join(dir, '.ignored.md'), 'hidden');
  for (const name of ['.private', 'node_modules']) {
    mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, name, 'test.md'), 'ignored');
    await assert.rejects(kb.readContent(prefix + name + '/test.md'));
  }
  assert.equal(kb.origin, sourceOrigin({ baseUrl: MARKDOWN_URL, kbUri: dir }));
  const list = await kb.listFiles();
  assert.deepEqual(await kb.listFiles(), list);
  const uri = prefix + encodeURIComponent('说明') + '/a%20%23%25.MD';
  assert.deepEqual(list.map(item => item.uri), [uri, prefix + 'empty.md']);
  assert.equal(list[0]!.size, Buffer.byteLength(content));
  assert.ok(list[0]!.modTime);
  assert.equal(await kb.readContent(uri), content);
  assert.equal(await kb.readContent(prefix + 'empty.md'), '');
  await assert.rejects(kb.find('x', { limit: 1, readContent: true }), /本地索引/);
  const signal = AbortSignal.abort();
  await assert.rejects(kb.listFiles(signal), { name: 'AbortError' });
  await assert.rejects(kb.readContent(uri, signal), { name: 'AbortError' });
});

test('Markdown 读取拒绝跨源、路径穿越、混合分隔符、非法编码和非 Markdown', async t => {
  const dir = makeTempDir('markdown-');
  t.after(() => cleanupTempDir(dir));
  const kb = client(dir);
  writeFileSync(path.join(dir, 'ok.md'), '# ok');
  writeFileSync(path.join(dir, 'bad.md'), Buffer.from([0xc3, 0x28]));
  writeFileSync(path.join(dir, 'file.txt'), 'text');
  for (const name of ['bad.md', 'file.txt', '.ignored.md', '/ok.md', './ok.md', '%2e%2e/ok.md',
    '..%2Fok.md', '..%5Cok.md', 'prefix%3Aok.md', '%6Fk.md', '%zz.md', '%00.md', 'ok.md?x.md']) {
    await assert.rejects(kb.readContent('markdown://local/' + name));
  }
  await assert.rejects(kb.readContent('markdown://other/ok.md'));
});

test('Markdown 清单不跟随目录链接，读取和指定链接根同样被拒绝', async t => {
  const dir = makeTempDir('markdown-');
  t.after(() => cleanupTempDir(dir));
  const root = path.join(dir, 'books');
  const sibling = path.join(dir, 'other');
  mkdirSync(root);
  mkdirSync(sibling);
  const target = path.join(sibling, 'outside.md');
  writeFileSync(target, '# outside');
  const link = path.join(root, 'link');
  symlinkSync(sibling, link, process.platform === 'win32' ? 'junction' : 'dir');
  const kb = client(root);
  if (process.platform !== 'win32') {
    symlinkSync(target, path.join(root, 'outside.md'));
    await assert.rejects(kb.readContent('markdown://local/outside.md'));
  }
  assert.deepEqual(await kb.listFiles(), []);
  await assert.rejects(kb.readContent('markdown://local/link/outside.md'));
  await assert.rejects(client(link).listFiles());
  await assert.rejects(client(path.join(link, 'subdir')).listFiles(), /目录无效/);
});

test('Markdown 清单失败或文件过大时抛错，避免将错误当成空清单', async t => {
  const dir = makeTempDir('markdown-');
  t.after(() => cleanupTempDir(dir));
  const kb = client(dir);
  assert.deepEqual(await kb.listFiles(), []);
  await assert.rejects(client(path.join(dir, 'missing')).listFiles());
  const file = path.join(dir, 'big.md');
  writeFileSync(file, '');
  truncateSync(file, 8 * 1024 * 1024 + 1);
  await assert.rejects(kb.listFiles(), /8 MiB/);
  await assert.rejects(kb.readContent('markdown://local/big.md'), /8 MiB/);
});
