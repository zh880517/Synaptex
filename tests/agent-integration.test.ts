import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { Projects } from '../src/integration/agents.js';
import { ProjectGraph } from '../src/workspace/project-graph.js';
import { createHttpServer, type HttpConsoleDeps } from '../src/server/index.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

async function setup(t: TestContext, enabled = true) {
  const data = makeTempDir('project-api-');
  const root = makeTempDir('repo-', data);
  const graph = new ProjectGraph(() => undefined);
  const server = createHttpServer({
    gateway: { async search(query) { return { query, results: [], latencyMs: 0, degraded: false }; } },
    config: defaultConfig(), log: null,
    console: enabled ? { projects: new Projects(data, graph) } as HttpConsoleDeps : undefined,
  });
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    cleanupTempDir(data);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const post = async (action: string, body: object, status = 200) => {
    const result = await fetch(url + '/api/projects/' + action, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-synaptex-request': '1' },
      body: JSON.stringify(body),
    });
    const text = await result.text();
    assert.equal(result.status, status, text);
    return JSON.parse(text);
  };
  return { root, post, url, data };
}

test('添加工作区不写项目，文件夹名兜底，改名与重新装配保留地址', async t => {
  const { root, post, data } = await setup(t);
  const p = await post('add', { path: root });
  assert.equal(p.name, path.basename(root));
  await post('add', { path: root + path.sep }, 400);
  await post('rename', { id: p.id, name: ' 分支甲 ' });
  assert.deepEqual(new Projects(data).list(), [{ ...p, name: '分支甲' }]);
  assert.equal(existsSync(path.join(root, '.synaptex')), false);
  assert.equal(existsSync(path.join(root, '.codex')), false);
});

test('项目接口拒绝缺请求头、非法目录、未注册 ID 和未知客户端', async t => {
  const { root, post, url } = await setup(t);
  assert.equal((await fetch(url + '/api/projects/add', { method: 'POST', body: '{}' })).status, 403);
  await post('add', { path: 'relative' }, 400);
  await post('add', { path: path.parse(root).root }, 400);
  await post('connect', { path: root, agent: 'codex' }, 400);
  const p = await post('add', { path: root });
  await post('connect', { id: p.id, agent: '../' }, 400);
  assert.equal((await fetch(url + '/api/integration/agents')).status, 404);
});

test('项目配置仅写选中的客户端，检测使用当前实际端口与项目地址', async t => {
  const { root, post, url } = await setup(t);
  const { id } = await post('add', { path: root });
  const { integration, graph } = await post('status', { id });
  assert.equal(graph.enabled, false);
  assert.equal(integration.server.url, url + '/mcp/' + id);
  assert.deepEqual(integration.server.tools, ['synaptex_answer']);
  assert.ok(integration.manual.prompt.includes(integration.server.url));
  assert.deepEqual(integration.agents.map((a: any) => a.connected), [false, false, false]);
  for (const agent of integration.agents) {
    assert.equal(existsSync(path.join(root, agent.path)), false);
    const result = await post('connect', { id, agent: agent.id });
    assert.equal(result.integration.agents.find((a: any) => a.id === agent.id).connected, true);
    assert.ok(readFileSync(path.join(root, agent.path), 'utf8').includes(integration.server.url));
  }
});

test('文档目录必须在工作区内，保留排除规则，拒绝陈旧提交', async t => {
  const { root, post, data } = await setup(t);
  const { id } = await post('add', { path: root });
  const docs = path.join(root, 'docs');
  mkdirSync(docs);
  const { digest } = (await post('status', { id })).docs;
  for (const folder of [data, '../', 'missing', '.hidden', 'docs/**']) {
    await post('folder', { id, digest, folder }, 400);
  }
  const first = await post('folder', { id, digest, folder: docs });
  assert.equal(first.docs.folder, 'docs');
  assert.deepEqual(first.docs.include, ['docs/**/*.md']);
  await post('folder', { id, digest, folder: '.' }, 409);
  const file = path.join(root, '.synaptex/config.json');
  writeFileSync(file, JSON.stringify({ version: 1, include: ['docs/**/*.md'], exclude: ['docs/draft/**'] }));
  const latest = await post('status', { id });
  const all = await post('folder', { id, folder: '.', digest: latest.docs.digest });
  assert.deepEqual(all.docs.include, ['**/*.md']);
  assert.deepEqual(all.docs.exclude, ['docs/draft/**']);
});

test('不能从概览覆盖自定义范围和损坏的配置', async t => {
  const { root, post } = await setup(t);
  const { id } = await post('add', { path: root });
  mkdirSync(path.join(root, '.synaptex'));
  const file = path.join(root, '.synaptex/config.json');
  const value = JSON.stringify({ version: 1, include: ['**/*.md', 'README.md'] });
  writeFileSync(file, value);
  const { docs } = await post('status', { id });
  assert.equal(docs.folder, null);
  await post('folder', { id, digest: docs.digest, folder: '.' }, 400);
  assert.equal(readFileSync(file, 'utf8'), value);
  writeFileSync(file, '{');
  assert.match((await post('status', { id })).docs.error, /配置|config/);
});

test('工作区列表 HEAD 与方法保护，损坏时禁止覆盖', async t => {
  const { url, post, data, root } = await setup(t);
  const endpoint = url + '/api/projects';
  assert.equal((await fetch(endpoint, { method: 'HEAD' })).status, 200);
  assert.equal((await fetch(endpoint, { method: 'POST' })).status, 405);
  const file = path.join(data, 'projects.json');
  writeFileSync(file, '{');
  await post('add', { path: root }, 503);
  assert.equal(readFileSync(file, 'utf8'), '{');
});

test('未装配项目管理时返回 503', async t => {
  const { url } = await setup(t, false);
  assert.equal((await fetch(url + '/api/projects')).status, 503);
});
