import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { parseConfig, resolveSources } from '../src/config.js';
import { MARKDOWN_URL } from '../src/kb/markdown.js';
import { SettingsError } from '../src/settings/errors.js';
import { createSourcesHarness } from './helpers/sources-harness.js';
import { readWeb } from './helpers/web.js';

const remote = { id: 'network', project: 'wiki', baseUrl: 'http://localhost:1933', kbUri: 'viking://resources/wiki', scope: 'project' };
const local = (kbUri: string) => ({ baseUrl: MARKDOWN_URL, kbUri, project: 'wiki' });
const entry = (kbUri: string) => ({ ...local(kbUri), id: 'docs', scope: 'project' });
const fieldError = (field: string) => (err: unknown) => err instanceof SettingsError
  && err.code === 'EINVALID' && err.fields.some(f => f.path === field);

test('单源目录可在保存前和保存后只读检测，按原配置形状落盘，保存不建库', async () => {
  let networkCalls = 0;
  const h = createSourcesHarness({ probe: async () => {
    networkCalls++;
    throw new Error('不应访问 HTTP');
  } });
  try {
    const source = local(h.dir);
    const empty = await h.sources.test({ source });
    assert.equal(empty.ok, false);
    assert.match(empty.error!, /没有可索引/);
    writeFileSync(path.join(h.dir, '测试.md'), '## 节\n内容');
    const result = await h.sources.test({ source });
    assert.equal(result.kbReachable, true);
    assert.equal(result.baseUrl, MARKDOWN_URL);
    assert.equal(h.read(), '');
    const saved = await h.sources.save({ mode: 'single', openviking: source });
    assert.equal(saved.requiresIndexRebuild, true);
    assert.deepEqual(saved.view.openviking, source);
    assert.deepEqual(JSON.parse(h.read()).openviking, source);
    assert.equal((await h.sources.test({ sourceId: 'default' })).ok, true);
    assert.equal(networkCalls, 0);
    assert.equal(h.index.current(), undefined);
  } finally {
    await h.dispose();
  }
});

test('本地和远端可共存，按 sourceId 只对远端调用 HTTP 探测', async () => {
  const calls: string[] = [];
  const h = createSourcesHarness({ probe: async ({ baseUrl }) => {
    calls.push(baseUrl);
    return { ok: true, kbReachable: true, latencyMs: 1, origin: baseUrl };
  } });
  try {
    writeFileSync(path.join(h.dir, 'a.md'), '# 说明');
    const saved = await h.sources.save({ mode: 'multi', sources: [entry(h.dir), remote] });
    assert.deepEqual(resolveSources(parseConfig(JSON.parse(h.read()))), saved.view.sources);
    assert.equal((await h.sources.test({ sourceId: 'docs' })).ok, true);
    assert.equal((await h.sources.test({ sourceId: 'network' })).ok, true);
    assert.deepEqual(calls, [remote.baseUrl]);
    const missing = await h.sources.test({ source: local(path.join(h.dir, 'missing')) });
    assert.equal(missing.ok, false);
    assert.equal(missing.error!.includes(h.dir), false);
    assert.deepEqual(calls, [remote.baseUrl]);
  } finally {
    await h.dispose();
  }
});

test('本地目录拒绝相对路径和重复目录，只接受保留的本地地址', async () => {
  const h = createSourcesHarness();
  try {
    await assert.rejects(h.sources.test({ source: local('docs') }), fieldError('source.kbUri'));
    await assert.rejects(h.sources.save({ mode: 'single', openviking: local('docs') }), fieldError('openviking.kbUri'));
    await assert.rejects(h.sources.save({ mode: 'multi', sources: [remote, entry('docs')] }), fieldError('sources[1].kbUri'));
    const duplicate = { ...entry(h.dir + path.sep), id: 'other' };
    await assert.rejects(h.sources.save({ mode: 'multi', sources: [entry(h.dir), duplicate] }), fieldError('sources[1].kbUri'));
    assert.throws(() => parseConfig({ openviking: { ...local(h.dir), baseUrl: 'local://anything' } }));
    assert.equal(h.read(), '');
  } finally {
    await h.dispose();
  }
});

test('知识源表单切换类型保留两份草稿，保存多源仅提交当前类型的字段', () => {
  const html = readWeb('settings.html');
  assert.match(html, /id="source-type"/);
  assert.match(html, /id="sources-add-local"/);
  const script = readWeb('sources.js').replace(/^import [^;]+;$/gm, '').replace(/^export .*;$/gm, '');
  const state = { mode: 'multi', rows: [{ ...remote }], defaultProject: '' };
  const context = vm.createContext({ state });
  vm.runInContext(script, context);
  const row = state.rows[0]!;
  context.switchType(row, true);
  assert.equal(row.baseUrl, MARKDOWN_URL);
  assert.equal(row.kbUri, '');
  row.kbUri = '/example/docs';
  context.switchType(row, false);
  assert.equal(row.kbUri, remote.kbUri);
  assert.equal(row.baseUrl, remote.baseUrl);
  context.switchType(row, true);
  const saved = JSON.parse(JSON.stringify(context.sourcesSaveBody()));
  assert.deepEqual(saved.sources, [{ ...remote, ...local('/example/docs'), enabled: true }]);
});
