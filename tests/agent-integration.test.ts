import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { defaultConfig } from '../src/config.js';
import type { FolderPicker } from '../src/integration/folder-picker.js';
import { Projects } from '../src/integration/agents.js';
import { WorkspaceKnowledge } from '../src/workspace/knowledge.js';
import { ProjectGraph } from '../src/workspace/project-graph.js';
import { createHttpServer, type HttpConsoleDeps } from '../src/server/index.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

async function setup(t: TestContext, enabled = true, picker?: FolderPicker) {
  const data = makeTempDir('project-api-');
  const root = makeTempDir('repo-', data);
  const documents = new WorkspaceKnowledge({ dataDir: data, embed: async () => { throw new Error('offline'); } });
  const graph = new ProjectGraph(() => undefined);
  const server = createHttpServer({
    gateway: { async search(query) { return { query, results: [], latencyMs: 0, degraded: false }; } },
    config: defaultConfig(), log: null,
    console: enabled ? { projects: new Projects(data, graph, picker), documents } as HttpConsoleDeps : undefined,
  });
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    documents.close();
    cleanupTempDir(data);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const post = async (action: string, body: object, status = 200) => {
    const result = await fetch(url + '/api/projects/' + action, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-synaptex-request': '1', origin: url },
      body: JSON.stringify(body),
    });
    const text = await result.text();
    assert.equal(result.status, status, text);
    return JSON.parse(text);
  };
  return { root, post, url, data, documents };
}

test('选择文件夹仅返回路径，支持取消，无 CSRF 头或无效项目不能启动对话框', async t => {
  const inputs: Array<string | undefined> = [];
  let selection: string | null = null;
  const { root, post, url, data } = await setup(t, true, async start => {
    inputs.push(start);
    return selection;
  });
  const denied = await fetch(url + '/api/projects/pick-folder', { method: 'POST', body: '{}' });
  assert.equal(denied.status, 403);
  await post('pick-folder', { id: 'unknown' }, 400);
  assert.deepEqual(inputs, []);
  assert.deepEqual(await post('pick-folder', {}), { path: null });
  selection = root;
  assert.deepEqual(await post('pick-folder', {}), { path: root });
  assert.equal(existsSync(path.join(data, 'projects.json')), false);
  const { id } = await post('add', { path: root });
  assert.deepEqual(await post('pick-folder', { id }), { path: '.' });
  selection = path.join(root, '文档 甲');
  mkdirSync(selection);
  assert.deepEqual(await post('pick-folder', { id }), { path: '文档 甲' });
  selection = data;
  await post('pick-folder', { id }, 400);
  assert.deepEqual(inputs, [undefined, undefined, root, root, root]);
  assert.equal(existsSync(path.join(root, '.synaptex')), false);
});

test('选择器同一时间只打开一个，取消后能再次选择', async t => {
  const root = makeTempDir('picker-');
  t.after(() => cleanupTempDir(root));
  let finish!: (result: string | null) => void;
  const projects = new Projects(root, undefined, () => new Promise(resolve => { finish = resolve; }));
  const signal = new AbortController().signal;
  const first = projects.chooseFolder(undefined, signal);
  await assert.rejects(projects.chooseFolder(undefined, signal), /已打开/);
  finish(null);
  assert.deepEqual(await first, { path: null });
  const again = projects.chooseFolder(undefined, signal);
  finish(root);
  assert.deepEqual(await again, { path: root });
});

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

test('接入项只认工作区根目录的客户端文件夹，刷新后按实际目录计数', async t => {
  const { root, post } = await setup(t);
  const { id } = await post('add', { path: root });
  const visible = async () => (await post('status', { id })).integration.agents.map((a: { id: string }) => a.id);
  writeFileSync(path.join(root, '.mcp.json'), '{}');
  writeFileSync(path.join(root, '.codex'), 'file');
  mkdirSync(path.join(root, 'nested', '.agents'), { recursive: true });
  assert.deepEqual(await visible(), []);
  await post('connect', { id, agent: 'agents' }, 400);
  assert.equal(existsSync(path.join(root, '.agents')), false);
  mkdirSync(path.join(root, '.agents'));
  assert.deepEqual(await visible(), ['agents']);
  mkdirSync(path.join(root, '.claude'));
  assert.deepEqual(await visible(), ['claude', 'agents']);
});

test('项目配置仅写选中的客户端，检测使用当前实际端口与项目地址', async t => {
  const { root, post, url } = await setup(t);
  for (const dir of ['.codex', '.claude', '.agents']) mkdirSync(path.join(root, dir));
  const { id } = await post('add', { path: root });
  const { integration, graph } = await post('status', { id });
  assert.equal(graph.enabled, false);
  assert.equal(integration.server.url, '');
  assert.deepEqual(integration.server.tools, ['synaptex_answer', 'synaptex_project_configure']);
  assert.equal(integration.server.transport, 'stdio');
  assert.ok(integration.manual.prompt.includes(JSON.stringify(integration.server.stdio)));
  assert.deepEqual(integration.agents.map((a: any) => a.connected), [false, false, false]);
  for (const agent of integration.agents) {
    assert.equal(existsSync(path.join(root, agent.path)), false);
    const result = await post('connect', { id, agent: agent.id });
    assert.equal(result.integration.agents.find((a: any) => a.id === agent.id).connected, true);
    const text = readFileSync(path.join(root, agent.path), 'utf8');
    assert.match(text, /(?:"command"\s*:\s*"synaptex"|command\s*=\s*"synaptex")/);
    assert.match(text, /(?:"args"\s*:\s*\[\s*"mcp"\s*\]|args\s*=\s*\["mcp"\])/);
    assert.ok(!text.includes(url + '/mcp/' + id));
  }
});

test('保存文档目录立即建立独立库并监听，重选范围清理旧条目，同步不覆盖配置', async t => {
  const { root, post, documents } = await setup(t);
  const { id } = await post('add', { path: root });
  for (const name of ['docs', 'other']) {
    mkdirSync(path.join(root, name));
    writeFileSync(path.join(root, name, 'a.md'), '# ' + name + '\n\nWorkspace document');
  }
  const db = path.join(root, '.synaptex/index.db');
  const config = path.join(root, '.synaptex/config.json');
  const initial = await post('status', { id });
  assert.equal(existsSync(db), false);
  const first = await post('folder', { id, digest: initial.docs.digest, folder: 'docs' });
  assert.equal(existsSync(db), true);
  assert.deepEqual(documents.workspaces(), [root]);
  const { lastSyncedAt, ...counts } = first.docs.index;
  assert.ok(Number.isFinite(Date.parse(lastSyncedAt)));
  assert.deepEqual(counts, { state: 'ready', documents: 1, sections: 1 });
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).include, ['docs/**/*.md']);
  const prefix = 'markdown://workspace/';
  assert.ok(await documents.document(root, prefix + 'docs/a.md'));
  assert.equal((await post('status', { id })).docs.index.lastSyncedAt, lastSyncedAt);
  const next = await post('folder', { id, digest: first.docs.digest, folder: 'other' });
  assert.equal(next.docs.index.documents, 1);
  assert.equal(await documents.document(root, prefix + 'docs/a.md'), undefined);
  assert.ok(await documents.document(root, prefix + 'other/a.md'));
  const before = readFileSync(config, 'utf8');
  writeFileSync(path.join(root, 'other/b.md'), '# New\n\nAdded');
  assert.equal((await post('sync', { id })).docs.index.documents, 2);
  assert.equal(readFileSync(config, 'utf8'), before);
});

test('概览可以独立检查 CodeGraph，CLI 缺失时不提供初始化入口', async t => {
  const { root, post } = await setup(t);
  const { id } = await post('add', { path: root });
  const overview = await post('status', { id, deferGraph: true });
  assert.equal(overview.graph, undefined);
  assert.ok(overview.docs && overview.integration);
  const graph = await post('graph-status', { id });
  assert.equal(graph.canInitialize, false);
  assert.match(graph.message, /服务.*CLI/);
  assert.deepEqual((await post('status', { id })).graph, graph);
});

test('知识库范围只取工作区本地配置，外部改动、移走和恢复均不写入服务设置', async t => {
  const { root, post, data } = await setup(t);
  const item = await post('add', { path: root });
  const { id } = item;
  const registry = path.join(data, 'projects.json');
  const saved = readFileSync(registry, 'utf8');
  assert.deepEqual(Object.keys(item).sort(), ['aliases', 'currentPath', 'id', 'name', 'path']);
  const local = path.join(root, '.synaptex', 'config.json');
  const status = async () => (await post('status', { id })).docs;
  await post('folder', { id, digest: (await status()).digest, folder: '.' });
  assert.equal((await status()).folder, '.');
  mkdirSync(path.join(root, 'guides'));
  writeFileSync(local, JSON.stringify({ version: 1, include: ['guides/**/*.md'] }));
  assert.equal((await status()).folder, 'guides');
  renameSync(local, local + '.disabled');
  assert.deepEqual((await status()).include, []);
  assert.equal(existsSync(local), false);
  renameSync(local + '.disabled', local);
  assert.equal((await status()).folder, 'guides');
  assert.equal(readFileSync(registry, 'utf8'), saved);
  assert.equal(existsSync(path.join(data, 'config.json')), false);
  assert.equal(existsSync(path.join(data, 'workspaces.json')), false);
});

test('配置保存后若索引失败提示修复并允许重试，不将失败当作就绪', async t => {
  const { root, post } = await setup(t);
  const { id } = await post('add', { path: root });
  const { digest } = (await post('status', { id })).docs;
  writeFileSync(path.join(root, 'bad.md'), Buffer.from([255, 255]));
  const failure = await post('folder', { id, folder: '.', digest }, 503);
  assert.match(failure.error.message, /配置已保存.*索引同步失败/);
  assert.equal((await post('status', { id })).docs.index.state, 'pending');
  writeFileSync(path.join(root, 'bad.md'), '# Fixed\n\nReady');
  assert.equal((await post('sync', { id })).docs.index.documents, 1);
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

test('外部目录必须由当前项目选择并确认，配置变动、移除与重启均受本机授权限制', async t => {
  let dir = '';
  const { root, data, post, documents } = await setup(t, true, async () => dir);
  const { id } = await post('add', { path: root });
  dir = makeTempDir('external-', data);
  writeFileSync(path.join(dir, 'a.md'), '# External\n\n正文');
  const config = path.join(root, '.synaptex', 'config.json');
  const status = async () => (await post('status', { id })).docs;
  const pick = () => post('pick-folder', { id, source: true });
  const first = (await status()).digest;
  await post('source', { id, operation: 'add', digest: first, folder: dir }, 400);
  const choice = await pick();
  assert.ok(choice.external && choice.token);
  const other = await post('add', { path: makeTempDir('other-', data) });
  await post('source', { id: other.id, token: choice.token, digest: first, operation: 'add' }, 400);
  const added = (await post('source', { id, operation: 'add', token: choice.token, digest: first })).docs;
  assert.equal(added.sources[0].authorized, true);
  const sourceId = added.sources[0].id;
  const uri = 'markdown://' + sourceId + '/a.md';
  assert.equal(added.index.documents, 1);
  const change = { id, digest: added.digest, sourceId };
  await post('source', { ...change, token: choice.token, operation: 'authorize' }, 400);
  const restarted = new WorkspaceKnowledge({ dataDir: data, embed: async () => { throw Error('offline'); } });
  try {
    assert.match((await restarted.document(root, uri))!.content, /External/);
  } finally { restarted.close(); }
  const revoked = await post('source', { ...change, operation: 'revoke' });
  assert.equal(revoked.docs.sources[0].authorized, false);
  await assert.rejects(documents.document(root, uri), /授权/);
  await post('source', { ...change, operation: 'authorize', token: (await pick()).token });
  const content = JSON.parse(readFileSync(config, 'utf8'));
  content.sources[0].exclude = ['drafts/**'];
  writeFileSync(config, JSON.stringify(content));
  await assert.rejects(documents.synchronize(root), /授权/);
  assert.equal((await status()).sources[0].authorized, false);
  await post('source', { ...change, operation: 'authorize', digest: (await status()).digest, token: (await pick()).token });
  await post('remove', { id });
  await assert.rejects(documents.synchronize(root), /授权/);
  assert.ok(existsSync(path.join(dir, 'a.md')));
});

test('v1 添加外部来源保留过滤规则，热更新、离线与移除只影响对应索引', async t => {
  const { root, data, post, documents } = await setup(t, true, async () => dir);
  const dir = makeTempDir('external-', data);
  const { id } = await post('add', { path: root });
  mkdirSync(path.join(root, '.synaptex'));
  writeFileSync(path.join(root, '.synaptex/config.json'), JSON.stringify({
    version: 1, include: ['**/*.md'], exclude: ['private.md'],
  }));
  writeFileSync(path.join(root, 'private.md'), '# Excluded');
  writeFileSync(path.join(root, 'a.md'), '# Local\n\nOriginal');
  writeFileSync(path.join(dir, 'a.md'), '# External\n\nFirst');
  const { token } = await post('pick-folder', { id, source: true });
  const digest = (await post('status', { id })).docs.digest;
  const { docs } = await post('source', { id, operation: 'add', token, digest });
  assert.equal(docs.index.documents, 2);
  assert.equal(docs.index.bySource.length, 2);
  assert.deepEqual(docs.sources[0].exclude, ['private.md']);
  const sourceId = docs.sources[1].id;
  const uri = 'markdown://' + sourceId + '/a.md';
  const old = await documents.document(root, uri);
  assert.match(old!.content, /First/);
  writeFileSync(path.join(dir, 'a.md'), '# External\n\nUpdated');
  const deadline = Date.now() + 8000;
  while (!(await documents.document(root, uri))?.content.includes('Updated')) {
    assert.ok(Date.now() < deadline, '外部来源未监听');
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  renameSync(dir, dir + '-offline');
  assert.equal((await post('status', { id })).docs.sources[1].available, false);
  await assert.rejects(documents.document(root, uri));
  const result = await post('source', { id, sourceId, operation: 'remove', digest: docs.digest });
  assert.equal(result.docs.index.documents, 1);
  assert.equal(await documents.document(root, uri), undefined);
  assert.match((await documents.document(root, 'markdown://workspace/a.md'))!.content, /Original/);
  assert.ok(existsSync(path.join(dir + '-offline', 'a.md')));
});

test('选择带发布标记的外部目录自动使用按批更新，手动同步显式核对成稿', async t => {
  const { root, data, post, documents } = await setup(t, true, async () => dir);
  const dir = makeTempDir('batch-', data);
  writeFileSync(path.join(dir, 'a.md'), '# Batch\nv1');
  writeFileSync(path.join(dir, '.synaptex-revision'), '33333333-3333-4333-a333-333333333333');
  const { id } = await post('add', { path: root });
  const { token, published } = await post('pick-folder', { id, source: true });
  assert.ok(published);
  const digest = (await post('status', { id })).docs.digest;
  const { docs } = await post('source', { id, operation: 'add', token, digest });
  assert.equal(docs.sources[0].sync, 'publish');
  assert.equal(docs.index.documents, 1);
  const uri = 'markdown://' + docs.sources[0].id + '/a.md';
  writeFileSync(path.join(dir, 'a.md'), '# Batch\nv2');
  assert.match((await documents.document(root, uri))!.content, /v1/);
  await post('sync', { id });
  assert.match((await documents.document(root, uri))!.content, /v2/);
});

test('手动选择外部目录需本机确认，凭据绑定操作、项目和路径，取消或无效输入不写配置', async t => {
  const { root, post, url, data } = await setup(t);
  const { id } = await post('add', { path: root });
  const digest = (await post('status', { id })).docs.digest;
  const external = makeTempDir('external-docs-', data);
  writeFileSync(path.join(external, 'guide.md'), '# Approved\n\nPublished');
  writeFileSync(path.join(external, '.synaptex-revision'), '33333333-3333-4333-a333-333333333333');
  const file = path.join(root, '.synaptex/config.json');
  const scope = { id, operation: 'folder', digest };
  const body = { ...scope, path: '"' + external + '"' };
  for (const headers of [{ 'x-synaptex-request': '1' }, { origin: url }, { origin: 'http://example.org', 'x-synaptex-request': '1' }]) {
    const denied = await fetch(url + '/api/projects/prepare-folder', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    assert.equal(denied.status, 403);
  }
  for (const value of [data, '../sibling', '.synaptex', 'absent', '', path.parse(root).root]) {
    await post('prepare-folder', { ...scope, path: value }, 400);
  }
  await post('prepare-folder', { ...body, digest: 'expired' }, 409);
  const pick = () => post('prepare-folder', body);
  const selected = await pick();
  assert.equal(selected.path, external);
  assert.ok(selected.published && selected.external);
  await post('source', { ...scope, token: selected.token }, 400);
  await post('source', { ...scope, token: selected.token, confirmedPath: external }, 400);
  await post('source', { ...scope, token: (await pick()).token, confirmedPath: root }, 400);
  await post('source', { ...scope, token: (await pick()).token, operation: 'add', confirmedPath: external }, 400);
  assert.equal(existsSync(file), false);
  const result = await post('source', { ...scope, token: (await pick()).token, confirmedPath: external });
  const [source] = result.docs.sources;
  assert.equal(source.sync, 'publish');
  assert.equal(result.docs.index.documents, 1);
  const target = { id, digest: result.docs.digest, sourceId: source.id };
  await post('source', { ...target, operation: 'revoke' });
  const restore = { ...target, operation: 'authorize' };
  await post('prepare-folder', { ...restore, path: root }, 400);
  const { token } = await post('prepare-folder', { ...restore, path: external });
  const authorized = await post('source', { ...restore, token, confirmedPath: external });
  assert.equal(authorized.docs.sources[0].authorized, true);
});

test('手动添加与更换内部来源支持相对路径，保留原收录排除规则和来源 ID', async t => {
  const { root, post } = await setup(t);
  const { id } = await post('add', { path: root });
  mkdirSync(path.join(root, '.synaptex'));
  const scope = { include: ['docs/knowledge/**/*.md'], exclude: ['docs/evaluation/**'] };
  writeFileSync(path.join(root, '.synaptex/config.json'), JSON.stringify({ version: 1, ...scope }));
  for (const dir of ['docs/knowledge', '更多 文档', '替换']) {
    mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(path.join(root, dir, 'a.md'), '# Example\n\n' + dir);
  }
  const add = { id, operation: 'add', digest: (await post('status', { id })).docs.digest };
  await post('prepare-folder', { ...add, path: 'docs/knowledge' }, 400);
  const selection = await post('prepare-folder', { ...add, path: './更多 文档/' });
  assert.equal(selection.external, false);
  const added = await post('source', { ...add, token: selection.token });
  assert.equal(added.docs.index.documents, 2);
  assert.deepEqual(added.docs.sources[0].include, scope.include);
  assert.deepEqual(added.docs.sources[0].exclude, scope.exclude);
  const sourceId = added.docs.sources[1].id;
  const change = { id, sourceId, operation: 'replace', digest: added.docs.digest };
  const { token } = await post('prepare-folder', { ...change, path: '替换' });
  const replaced = await post('source', { ...change, token });
  assert.equal(replaced.docs.sources[1].root, '替换');
  assert.equal(replaced.docs.sources[1].id, sourceId);
  assert.equal(replaced.docs.index.documents, 2);
});

test('网页浏览只列本层普通目录，按名称筛选，禁止链接与外部请求，不启动系统选择器或保存配置', async t => {
  let picks = 0;
  const { root, data, url, post } = await setup(t, true, async () => { picks++; return null; });
  const { id } = await post('add', { path: root });
  const outside = makeTempDir('outside-', data);
  for (const name of ['项目 2', '项目 10', '.hidden', 'node_modules']) mkdirSync(path.join(root, name));
  mkdirSync(path.join(root, '项目 2', '子目录'));
  writeFileSync(path.join(root, 'note.md'), 'private');
  symlinkSync(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await post('folders', { id, path: '.' });
  assert.equal(result.path, root);
  assert.equal(result.parent, data);
  assert.deepEqual(result.folders, ['项目 2', '项目 10']);
  assert.deepEqual((await post('folders', { id, path: root, filter: '10' })).folders, ['项目 10']);
  assert.deepEqual((await post('folders', { id, path: '项目 2' })).folders, ['子目录']);
  assert.equal((await post('folders', { id, path: data })).selectable, false);
  assert.equal((await post('folders', { path: outside })).selectable, true);
  for (const value of ['link', 'note.md', 'missing', '..', '//server/share', '']) {
    await post('folders', { id, path: value }, 400);
  }
  await post('folders', { path: 'relative' }, 400);
  await post('folders', { id: 'unknown', path: root }, 400);
  for (const headers of [{ 'x-synaptex-request': '1' }, { origin: url }, { origin: 'https://example.org', 'x-synaptex-request': '1' }]) {
    const denied = await fetch(url + '/api/projects/folders', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ path: root }),
    });
    assert.equal(denied.status, 403);
  }
  assert.equal(picks, 0);
  assert.equal(existsSync(path.join(root, '.synaptex')), false);
});

test('项目重定向三步流程保留项目 ID、旧路径别名和外部来源授权', async t => {
  const { root, data, post, documents } = await setup(t);
  const target = makeTempDir('redirect-target-', data);
  const external = makeTempDir('redirect-external-', data);
  writeFileSync(path.join(external, 'guide.md'), '# Guide\n\nExternal');
  const source = { id: 'external', name: '外部文档', root: external, include: ['**/*.md'], exclude: [] };
  for (const workspace of [root, target]) {
    mkdirSync(path.join(workspace, '.synaptex'));
    writeFileSync(path.join(workspace, '.synaptex/config.json'), JSON.stringify({ version: 2, sources: [source] }));
  }
  const project = await post('add', { path: root });
  documents.grants.update(root, [source], source);
  assert.equal(documents.grants.allowed(root, source), true);

  const preview = await post('redirect-preview', { id: project.id, path: target });
  assert.equal(preview.id, project.id);
  const confirmed = await post('redirect-confirm', {
    id: project.id, path: target, token: preview.token, digest: preview.digest, configDigest: preview.configDigest,
  });
  assert.equal(confirmed.ok, true);
  const redirected = await post('redirect', {
    id: project.id, path: target, token: preview.token, digest: preview.digest, configDigest: preview.configDigest,
  });
  assert.equal(redirected.id, project.id);
  assert.equal(redirected.path, target);
  assert.deepEqual(redirected.aliases, [root]);
  assert.equal(documents.grants.allowed(target, source), true);
  assert.equal(existsSync(path.join(root, '.synaptex/config.json')), true);
  assert.equal(existsSync(path.join(target, '.synaptex/config.json')), true);
});
