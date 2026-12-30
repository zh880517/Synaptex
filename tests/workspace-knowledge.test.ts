import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { defaultConfig } from '../src/config.js';
import { embedLocal } from '../src/kb/embedded-retrieval.js';
import { startService } from '../src/service/index.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { WorkspaceKnowledge } from '../src/workspace/knowledge.js';
import { WorkspaceAnswerService } from '../src/answer/workspace.js';
import { equivalentQuestion } from '../src/answer/workspace-cache.js';
import { mcpConnection } from '../src/integration/project-files.js';
import { WORKSPACE_BUDGET, WORKSPACE_BUDGET_EXTRAS } from '../src/answer/defaults.js';
import { registerDshTools } from '../src/answer/dsh-tools.js';
import { ToolState } from '../src/answer/tool-state.js';
import { createWorkspaceRuntime } from '../src/workspace/runtime.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { registerProjectMcp } from './helpers/project-mcp.js';

const gateway = defaultConfig().gateway;
const offline = async () => { throw new Error('offline'); };

function fixture(t: TestContext, options: ConstructorParameters<typeof WorkspaceKnowledge>[0] = {}) {
  const dir = makeTempDir('workspace-docs-');
  const knowledge = new WorkspaceKnowledge({ embed: offline, ...options });
  t.after(() => {
    knowledge.close();
    cleanupTempDir(dir);
  });
  function checkout(name: string) {
    const root = path.join(dir, name);
    const docs = path.join(root, 'docs');
    const config = path.join(root, '.synaptex', 'config.json');
    const db = path.join(root, '.synaptex', 'index.db');
    const file = path.join(docs, 'battle.md');
    mkdirSync(docs, { recursive: true });
    const enable = (include = ['docs/**/*.md']) => {
      mkdirSync(path.dirname(config), { recursive: true });
      writeFileSync(config, JSON.stringify({ version: 1, include }));
    };
    const write = (text: string) => writeFileSync(file, '# DamageFormula\n' + text);
    const read = (sql = 'SELECT uri,content FROM documents ORDER BY uri') => {
      const connection = new DatabaseSync(db, { readOnly: true });
      try { return JSON.stringify(connection.prepare(sql).all()); }
      finally { connection.close(); }
    };
    return { root, docs, config, db, file, write, read, enable };
  }
  return { dir, knowledge, checkout };
}

async function until(check: () => boolean, reason: string, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= end) assert.fail(reason);
    await delay(35);
  }
}

if (process.env.SYNAPTEX_TEST_OLLAMA === '1') {
  test('本机 BGE-M3 实测：首次建库、热更新一个章节、混合检索', async t => {
    const batches: number[] = [];
    const { checkout, knowledge } = fixture(t, { embed: (inputs, signal) => {
      batches.push(inputs.length);
      return embedLocal(inputs, signal);
    } });
    const w = checkout('ollama');
    w.enable();
    w.write('## 伤害\n暴击倍率是两倍。\n## 护盾\n护盾在生命值之前消耗。');
    const start = performance.now();
    const kb = await knowledge.resolve(w.root, gateway);
    const fulltext = performance.now();
    const ready = () => w.read('SELECT count(*) AS n FROM embedded_parts WHERE vector IS NULL') === '[{"n":0}]';
    await until(ready, '首次嵌入超时', 45_000);
    const initial = performance.now();
    assert.ok(kb);
    assert.equal(batches.length, 1);
    const before = performance.now();
    w.write('## 伤害\n暴击倍率是三倍。\n## 护盾\n护盾在生命值之前消耗。');
    await until(() => w.read().includes('三倍'), '全文未更新');
    const updated = performance.now();
    await until(ready, '未补齐向量', 35_000);
    const embedded = performance.now();
    const result = await kb.search('暴击伤害倍率是多少');
    assert.equal(result.embeddedRetrieval?.[0]?.mode, 'hybrid');
    assert.match(JSON.stringify(result.results[0]), /三倍/);
    assert.deepEqual(batches.slice(1), [1]);
    t.diagnostic(JSON.stringify({ batches, initialFtsMs: fulltext - start, initialHybridMs: initial - start,
      updateFtsMs: updated - before, updateHybridMs: embedded - before, searchMs: result.latencyMs }));
  });
}

test('工作区文档清单使用 Markdown H1 作为文档标题', async t => {
  const { checkout, knowledge } = fixture(t);
  const w = checkout('document-title');
  w.enable();
  w.write('## 具体触发条件和结论\n正文');
  const documents = await knowledge.documents(w.root);
  assert.deepEqual(documents.map(item => ({ title: item.title, sections: item.sections })), [
    { title: 'DamageFormula', sections: 1 },
  ]);
});

test('真实 HTTP MCP：并发激活两份检出，同路径同标题互不串库；无配置无副作用，配置错误不回退', async t => {
  let batches = 0;
  const { dir, checkout, knowledge } = fixture(t, { embed: async () => { batches++; return offline(); } });
  const a = checkout('main'), b = checkout('release'), c = checkout('legacy');
  a.enable(); b.enable();
  a.write('mainAlpha'); b.write('releaseBeta'); c.write('legacyGamma');
  const config = defaultConfig();
  const service = await startService({
    dataDir: path.join(dir, 'service'), config, port: 0, lockFile: null,
    secretStore: createMemorySecretStore(), createAnswer: () => undefined,
    workspaceRuntime: { knowledge }, info: () => {}, error: () => {},
  });
  const clients: Client[] = [];
  try {
    const connect = async (root: string) => {
      const client = new Client({ name: 'workspace-e2e', version: '1' });
      clients.push(client);
      const endpoint = await registerProjectMcp(service.url, root);
      await client.connect(new StreamableHTTPClientTransport(endpoint));
      return client;
    };
    const main = await connect(a.root);
    const release = await connect(b.root);
    const legacy = await connect(c.root);
    const ask = async (client: Client, workspace?: string) => client.callTool({
      name: 'synaptex_answer', arguments: { query: 'DamageFormula', workspace },
    });
    const denied = await ask(main, b.root);
    assert.equal(denied.isError, true);
    assert.equal(batches, 0, '跨工作区请求不得激活任何一份索引');
    const results = await Promise.all([ask(main), ask(release), ask(main, a.root), ask(legacy)]);
    for (const i of [0, 2]) {
      assert.match(JSON.stringify(results[i]), /mainAlpha/);
      assert.doesNotMatch(JSON.stringify(results[i]), /releaseBeta/);
    }
    assert.match(JSON.stringify(results[1]), /releaseBeta/);
    assert.doesNotMatch(JSON.stringify(results[1]), /mainAlpha/);
    assert.doesNotMatch(JSON.stringify(results[3]), /legacyGamma|mainAlpha|releaseBeta/);
    assert.equal(existsSync(path.dirname(c.db)), false);
    assert.equal(batches, 2);
    assert.match(a.read(), /mainAlpha/);
    assert.match(b.read(), /releaseBeta/);
    assert.equal(existsSync(path.join(service.dataDir, 'index.db')), false);
    writeFileSync(a.config, '{');
    const invalid = await ask(main);
    assert.equal(invalid.isError, true);
    assert.match(JSON.stringify(invalid), /config.json/);
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await service.close();
  }
  await assert.rejects(knowledge.resolve(b.root, gateway), /已关闭/);
});

test('服务台工作区搜索与预览：拒绝跨库和过期指针，预览只返回结构和文本', async t => {
  const { dir, checkout, knowledge } = fixture(t);
  const a = checkout('main'), b = checkout('release'), c = checkout('unconfigured');
  a.enable(); b.enable();
  a.write('**mainAlpha**\n\n## Other\n完整内容');
  b.write('releaseBeta');
  const service = await startService({
    dataDir: path.join(dir, 'service'), config: defaultConfig(), port: 0, lockFile: null,
    secretStore: createMemorySecretStore(), createAnswer: () => undefined,
    workspaceRuntime: { knowledge }, info: () => {}, error: () => {},
  });
  const api = 'http://127.0.0.1:' + service.port + '/api/workspace-docs';
  const post = (endpoint: string, workspace: string, body: object) => fetch(api + '/' + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-synaptex-request': '1' },
    body: JSON.stringify({ workspace, ...body }),
  });
  try {
    const query = { query: 'DamageFormula' };
    assert.deepEqual(await (await fetch(api)).json(), { workspaces: [] });
    assert.equal((await fetch(api + '/search', { method: 'POST' })).status, 403);
    assert.equal((await post('search', c.root, query)).status, 400);
    assert.equal(existsSync(path.dirname(c.db)), false);
    const result = await (await post('search', a.root, query)).json() as { results: { uri: string; sectionId: string }[] };
    const hit = result.results[0]!;
    assert.ok(hit.sectionId);
    assert.deepEqual(await (await fetch(api)).json(), { workspaces: [a.root] });
    const listed = await (await fetch(api + '?workspace=' + encodeURIComponent(a.root))).json() as {
      workspaces: string[]; documents: { uri: string; source: string; title: string; sections: number }[];
    };
    assert.deepEqual(listed.workspaces, [a.root]);
    assert.deepEqual(listed.documents.map(item => ({ source: item.source, title: item.title, sections: item.sections })), [
      { source: 'workspace', title: 'DamageFormula', sections: 2 },
    ]);
    const preview = await (await post('preview', a.root, hit)).json() as { path: string; nodes: unknown[] };
    assert.deepEqual(Object.keys(preview).sort(), ['nodes', 'path']);
    assert.equal(preview.path, 'docs/battle.md');
    assert.match(JSON.stringify(preview.nodes), /strong.*mainAlpha.*完整内容/);
    assert.equal((await post('preview', b.root, hit)).status, 409);
    assert.equal((await post('preview', a.root, { uri: 'markdown://workspace/../README.md' })).status, 409);
    a.write('changed');
    await until(() => a.read().includes('changed'), '文档未更新');
    assert.equal((await post('preview', a.root, hit)).status, 409);
    renameSync(a.config, a.config + '.disabled');
    assert.deepEqual(await (await fetch(api)).json(), { workspaces: [b.root] });
    assert.equal((await post('preview', a.root, hit)).status, 409);
  } finally { await service.close(); }
});

test('真实监听：保存、目录变动、移除、配置切换都无需新请求', async t => {
  const { checkout, knowledge } = fixture(t);
  const w = checkout('live');
  w.enable();
  w.write('original');
  await knowledge.resolve(w.root, gateway);
  w.write('revision');
  await until(() => w.read().includes('revision'), '编辑未同步');
  const extra = path.join(w.docs, 'new');
  mkdirSync(extra);
  writeFileSync(path.join(extra, 'feature.md'), '# Feature\nextraChapter');
  await until(() => w.read().includes('extraChapter'), '新增目录未同步');
  renameSync(w.file, path.join(w.root, 'old.txt'));
  await until(() => !w.read().includes('revision'), '移出未同步');
  renameSync(extra, path.join(w.root, 'archive'));
  await until(() => w.read() === '[]', '目录移动未同步');
  w.enable(['archive/**/*.md']);
  await until(() => w.read().includes('extraChapter'), '配置范围变更未同步');
  renameSync(w.config, w.config + '.disabled');
  await delay(450);
  writeFileSync(path.join(w.root, 'archive', 'feature.md'), '# AfterDisable');
  await delay(400);
  assert.doesNotMatch(w.read(), /AfterDisable/);
  assert.equal(await knowledge.resolve(w.root, gateway), undefined);
});

test('同一目录替换分支和离线等长等时间戳变更可恢复；空闲后停止监听', async t => {
  const { checkout, knowledge } = fixture(t, { idleMs: 800 });
  const w = checkout('switch');
  w.enable();
  const stamp = new Date(1_700_000_000_000);
  w.write('branchOne');
  utimesSync(w.file, stamp, stamp);
  await knowledge.resolve(w.root, gateway);
  renameSync(w.docs, path.join(w.root, 'previous'));
  mkdirSync(w.docs);
  w.write('branchTwo');
  utimesSync(w.file, stamp, stamp);
  await until(() => w.read().includes('branchTwo'), '新分支未同步');
  await delay(950);
  w.write('branchTri');
  utimesSync(w.file, stamp, stamp);
  await delay(350);
  assert.match(w.read(), /branchTwo/);
  await knowledge.resolve(w.root, gateway);
  assert.match(w.read(), /branchTri/);
  knowledge.close();
  w.write('branchEnd');
  utimesSync(w.file, stamp, stamp);
  const restarted = new WorkspaceKnowledge({ embed: offline });
  try {
    await restarted.resolve(w.root, gateway);
    assert.match(w.read(), /branchEnd/);
  } finally { restarted.close(); }
});

test('向量后台重试，推理未完成时全文可用，关闭取消模型请求', async t => {
  let calls = 0;
  let running: AbortSignal | undefined;
  const { checkout, knowledge } = fixture(t, {
    retryMs: 100,
    embed: async (inputs, signal) => {
      calls++;
      if (calls === 1) return offline();
      if (calls === 2) return inputs.map(() => new Float32Array(1024).fill(1 / 32));
      running = signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const w = checkout('retry');
  w.enable();
  w.write('initial');
  const first = await knowledge.resolve(w.root, gateway);
  assert.ok(first);
  assert.match(JSON.stringify((await first.search('DamageFormula')).results), /initial/);
  await until(() => w.read('SELECT count(vector) AS n FROM embedded_parts') === '[{"n":1}]', '没有补齐向量');
  w.write('replacement');
  await until(() => !!running, '未启动推理');
  assert.match(JSON.stringify((await first.search('DamageFormula')).results), /replacement/);
  knowledge.close();
  assert.ok(running?.aborted);
});

test('文档工作区跳过组映射、全局检索和代码检查，DSH 获得当前库章节', async t => {
  const { dir, checkout, knowledge } = fixture(t);
  const w = checkout('docs');
  w.enable(); w.write('workspaceEvidence');
  const runtime = createWorkspaceRuntime({ dataDir: dir, knowledge });
  let unexpected = 0;
  const runner = new WorkspaceAnswerService({
    gateway: { async search() { unexpected++; throw new Error('global'); } },
    sources() { unexpected++; return []; }, sections: undefined, workspaces: runtime.store,
    documents: root => knowledge.resolve(root, gateway),
    codeGraph: { ...runtime.detector, invalidate() {}, async detect() { unexpected++; return { available: false, checkedAt: 0 }; } },
    dsh: { async answerWorkspace(input) {
      assert.ok(input.documentGateway);
      assert.match(JSON.stringify(input.seeds), /workspaceEvidence/);
      return 'docs/battle.md#DamageFormula';
    } },
  });
  const result = await runner.answerWorkspace({ workspace: w.root, query: 'DamageFormula' });
  assert.equal(result.text, 'docs/battle.md#DamageFormula');
  assert.equal(unexpected, 0);
});

test('项目 MCP 绑定工作区文档，只有该工作区 CodeGraph 可用时才叠加代码工具', async t => {
  const { dir, checkout, knowledge } = fixture(t);
  const w = checkout('project');
  w.enable();
  w.write('projectEvidence');
  const runtime = createWorkspaceRuntime({ dataDir: dir, knowledge });
  const checked: string[] = [];
  let available = false;
  let globalCalls = 0;
  const runner = new WorkspaceAnswerService({
    gateway: { async search() { globalCalls++; throw new Error('global'); } },
    sources() { globalCalls++; return []; },
    sections: undefined, workspaces: runtime.store,
    documents: root => knowledge.resolve(root, gateway),
    codeGraph: {
      ...runtime.detector,
      async checkStatus(root) { checked.push(root); return { available, checkedAt: 0 }; },
    },
    codeGraphBackend: runtime.codeGraph,
    grepBackend: runtime.grep,
    dsh: { async answerWorkspace(input) {
      assert.match(JSON.stringify(input.seeds), /projectEvidence/);
      const names: string[] = [];
      const tools = {
        register(definition: { name: string }) { names.push(definition.name); },
        schemas() { return names.map(name => ({ name })); },
      };
      await registerDshTools({ tools }, {
        workspace: input, state: new ToolState(WORKSPACE_BUDGET, WORKSPACE_BUDGET_EXTRAS),
        log() {}, toolTimeoutMs: 500,
      });
      return names.sort().join(',');
    } },
  });
  const input = { workspace: w.root, query: 'DamageFormula', projectBound: true };
  assert.equal((await runner.answerWorkspace(input)).text, 'knowledge_expand,knowledge_search');
  available = true;
  assert.equal((await runner.answerWorkspace(input)).text,
    'code_grep,codegraph_read,codegraph_search,knowledge_expand,knowledge_search');
  assert.deepEqual(checked, [w.root, w.root]);
  assert.equal(globalCalls, 0);
});

test('相似问法只归一化问句措辞，不混用否定、参数、标识符、字面量或格式要求', () => {
  const key = equivalentQuestion('如何配置技能 182 的偏移');
  assert.equal(equivalentQuestion('请问，怎么配置技能 182 的偏移？'), key);
  for (const other of ['如何不配置技能 182 的偏移', '如何配置技能 183 的偏移', '如何配置技能 182 的偏移，输出 Markdown']) {
    assert.notEqual(equivalentQuestion(other), key);
  }
  for (const literal of ['Foo', '0.5', '>=', '“怎样配置”']) {
    assert.notEqual(equivalentQuestion('怎么配置' + literal), equivalentQuestion('怎么配置' +
      literal.replace('Foo', 'foo').replace('0.5', '0').replace('>=', '>').replace('怎样', '如何')));
  }
});

test('真实 stdio → HTTP 保留聊天元数据，只有同一聊天、范围和文档版本复用 DSH 结果', async t => {
  const { dir, checkout, knowledge } = fixture(t);
  const w = checkout('cache');
  w.enable(); w.write('DamageFormula 如何配置伤害');
  const runtime = createWorkspaceRuntime({ dataDir: dir, knowledge });
  let now = 0, generated = 0;
  const service = await startService({
    dataDir: path.join(dir, 'service'), config: defaultConfig(), port: 0, lockFile: null,
    secretStore: createMemorySecretStore(), workspaceRuntime: { knowledge }, info() {}, error() {},
    createAnswer: ({ gateway: global }) => {
      const runner = new WorkspaceAnswerService({
        gateway: global, sources: () => [], workspaces: runtime.store, sections: undefined,
        documents: root => knowledge.resolve(root, gateway), now: () => now,
        codeGraph: { ...runtime.detector, async checkStatus() { return { available: false, checkedAt: 0 }; } },
        dsh: { async answerWorkspace() { return '答案' + (++generated) + '（docs/battle.md#DamageFormula）'; } },
      });
      return { async answer() { return assert.fail('global'); }, answerWorkspace: runner.answerWorkspace.bind(runner) };
    },
  });
  const client = new Client({ name: 'cache-stdio', version: '1' });
  try {
    await registerProjectMcp(service.url, w.root);
    const { stdio } = mcpConnection(service.url, dir);
    await client.connect(new StdioClientTransport({ ...stdio, args: [stdio.args[0]!, service.url], cwd: w.root }));
    const tool = (await client.listTools()).tools[0]!;
    assert.match(tool.description!, /优先复用.*无需调用/);
    assert.equal(tool.inputSchema.properties?.threadId, undefined);
    const meta = { threadId: 't1', sessionId: 's1' };
    const ask = async (_meta: Record<string, unknown>, args = {}) => {
      const result = await client.callTool({ name: tool.name, _meta, arguments: { query: '如何配置 DamageFormula 伤害', ...args } });
      assert.ok(!result.isError, JSON.stringify(result));
      return JSON.stringify(result.content);
    };
    const first = await ask(meta);
    assert.match(first, /答案1/);
    assert.equal(await ask(meta, { query: '请问，怎样配置 DamageFormula 伤害？' }), first);
    assert.notEqual(await ask({ ...meta, threadId: 't2' }), first);
    assert.notEqual(await ask({ ...meta, sessionId: 's2' }), first);
    assert.notEqual(await ask({}), await ask({}));
    assert.notEqual(await ask({ threadId: 1 }), await ask({ threadId: 1 }));
    assert.notEqual(await ask(meta, { topK: 2 }), first);
    assert.notEqual(await ask(meta, { source: 'workspace' }), first);
    assert.equal(await ask(meta), first);
    now = 300_000;
    const expired = await ask(meta);
    assert.notEqual(expired, first);
    w.write('DamageFormula 如何配置伤害 changed');
    await until(() => w.read().includes('changed'), '文档变更未收录');
    const changed = await ask(meta);
    assert.notEqual(changed, expired);
    assert.equal(await ask(meta), changed);
    await knowledge.synchronize(w.root);
    assert.notEqual(await ask(meta), changed);
  } finally {
    await client.close();
    await service.close();
  }
});

test('代码答案须复核原工具结果；变更、失败、证据不全及发布批次切换均重新生成', async t => {
  const { dir, checkout, knowledge } = fixture(t);
  const w = checkout('code');
  w.enable(); w.write('DamageFormula');
  const marker = path.join(w.docs, '.synaptex-revision');
  writeFileSync(marker, '22222222-2222-4222-a222-222222222221');
  writeFileSync(w.config, JSON.stringify({ version: 2, sources: [
    { id: 'battle', name: '成稿', root: 'docs', sync: 'publish', include: ['**/*.md'] },
  ] }));
  const runtime = createWorkspaceRuntime({ dataDir: dir, knowledge });
  let code = 'a', calls = 0, reads = 0, incomplete = false, resync = false;
  const runner = new WorkspaceAnswerService({
    gateway: { search: async () => assert.fail('global') }, workspaces: runtime.store, sections: undefined,
    documents: root => knowledge.resolve(root, gateway), sources: () => [],
    codeGraph: { ...runtime.detector, async checkStatus() { return { available: true, checkedAt: 0 }; } },
    codeGraphBackend: {
      async search() { return { ok: true, text: 'symbol' }; },
      async read() {
        reads++;
        if (resync) {
          resync = false;
          await knowledge.synchronize(w.root);
        }
        return code ? { ok: true, text: code } : { ok: false, message: 'offline' };
      },
    },
    grepBackend: { async grep() { return { ok: true, text: 'grep' }; } },
    dsh: { async answerWorkspace(input) {
      await input.codeGraphBackend!.search(input.workspace, { query: 'DamageFormula' });
      await input.codeGraphBackend!.read(input.workspace, { symbol: 'DamageFormula' });
      await input.grepBackend!.grep(input.workspace, { pattern: 'DamageFormula' });
      if (incomplete) input.onIncomplete?.();
      return 'code ' + (++calls);
    } },
  });
  const ask = async () => (await runner.answerWorkspace({ workspace: w.root, projectBound: true,
    conversation: { threadId: 't' }, query: 'DamageFormula' })).text;
  assert.equal(await ask(), 'code 1');
  assert.equal(await ask(), 'code 1');
  assert.equal(reads, 2);
  code = 'b';
  assert.equal(await ask(), 'code 2');
  writeFileSync(marker, '22222222-2222-4222-a222-222222222222');
  assert.equal(await ask(), 'code 3');
  code = '';
  assert.equal(await ask(), 'code 4');
  assert.equal(await ask(), 'code 5');
  code = 'c'; incomplete = true;
  assert.equal(await ask(), 'code 6');
  assert.equal(await ask(), 'code 7');
  incomplete = false;
  assert.equal(await ask(), 'code 8');
  resync = true;
  assert.equal(await ask(), 'code 9');
});

test('多目录统一排序，弱相关目录的首条不能与准确命中并列满分', async t => {
  const { checkout, knowledge } = fixture(t);
  const w = checkout('pooled');
  w.enable();
  mkdirSync(path.join(w.root, 'guide'));
  writeFileSync(w.file, '# Notes\nOnly DamageFormula appears once in this general page.');
  writeFileSync(path.join(w.root, 'guide', 'b.md'), '# DamageFormula ShieldOrder\nDamageFormula ShieldOrder');
  const sources = ['docs', 'guide'].map((root, i) => ({
    id: i ? 'z-strong' : 'a-weak', name: root, root, include: ['**/*.md'],
  }));
  writeFileSync(w.config, JSON.stringify({ version: 2, sources }));
  const kb = await knowledge.resolve(w.root, gateway);
  const result = await kb!.search('DamageFormula ShieldOrder', 5);
  assert.deepEqual(result.results.map(row => row.source), ['z-strong', 'a-weak']);
  assert.ok(result.results[0]!.score > result.results[1]!.score);
});

test('按批发布不监听、不按时扫描，重启复用已同步批次，新标记才更新，手动可强制同步', async t => {
  const { checkout, knowledge } = fixture(t, { reconcileMs: 50 });
  const w = checkout('publish');
  w.enable();
  const source = { id: 'battle', name: '战斗', root: 'docs', sync: 'publish', include: ['**/*.md'] };
  writeFileSync(w.config, JSON.stringify({ version: 2, sources: [source] }));
  const marker = path.join(w.docs, '.synaptex-revision');
  const publish = (n: number) => writeFileSync(marker, '11111111-1111-4111-a111-' + String(n).padStart(12, '0') + '\n');
  const uri = 'markdown://battle/battle.md';
  w.write('stable');
  await assert.rejects(knowledge.resolve(w.root, gateway), /发布标记/);
  publish(1);
  assert.ok((await knowledge.resolve(w.root, gateway))?.requireDsh);
  w.write('notYetPublished');
  await delay(550);
  assert.match(w.read(), /stable/);
  assert.match((await knowledge.document(w.root, uri))!.content, /stable/);
  knowledge.close();
  const restarted = new WorkspaceKnowledge({ embed: offline });
  try {
    assert.match((await restarted.document(w.root, uri))!.content, /stable/);
    publish(2);
    assert.match((await restarted.document(w.root, uri))!.content, /notYetPublished/);
    writeFileSync(marker, 'bad');
    await assert.rejects(restarted.resolve(w.root, gateway), /发布标记/);
    publish(3);
    writeFileSync(w.file, Buffer.from([255, 255]));
    await assert.rejects(restarted.resolve(w.root, gateway));
    w.write('recovered');
    assert.match((await restarted.document(w.root, uri))!.content, /recovered/);
    w.write('manual');
    await restarted.synchronize(w.root);
    assert.match(w.read(), /manual/);
    renameSync(w.file, path.join(w.docs, 'next.md'));
    publish(4);
    assert.equal(await restarted.document(w.root, uri), undefined);
    assert.match((await restarted.document(w.root, 'markdown://battle/next.md'))!.content, /manual/);
  } finally { restarted.close(); }
});

test('同一工作区混用监听与发布，普通目录的文件事件与定时校验不会刷新成稿', async t => {
  const { checkout, knowledge } = fixture(t, { reconcileMs: 80 });
  const w = checkout('mixed');
  w.enable();
  w.write('published');
  const marker = path.join(w.docs, '.synaptex-revision');
  writeFileSync(marker, '22222222-2222-4222-a222-222222222221');
  const live = path.join(w.root, 'live');
  mkdirSync(live);
  const sources = [
    { id: 'battle', name: '成稿', root: 'docs', sync: 'publish', include: ['**/*.md'] },
    { id: 'guides', name: '指南', root: 'live', include: ['**/*.md'] },
  ];
  writeFileSync(w.config, JSON.stringify({ version: 2, sources }));
  await knowledge.resolve(w.root, gateway);
  w.write('offlineBatch');
  writeFileSync(marker, '22222222-2222-4222-a222-222222222222');
  writeFileSync(path.join(live, 'guide.md'), '# LiveGuide');
  await until(() => w.read().includes('LiveGuide'), '普通目录未刷新');
  assert.doesNotMatch(w.read(), /offlineBatch/);
  await knowledge.resolve(w.root, gateway);
  assert.match(w.read(), /offlineBatch/);
});

test('只有工作区 DSH 首轮扩充同篇证据，服务台和后续工具维持每篇两节', async t => {
  const { dir, checkout, knowledge } = fixture(t);
  const w = checkout('seeds');
  w.enable();
  for (const name of ['a', 'b', 'c']) {
    writeFileSync(path.join(w.docs, name + '.md'), Array.from({ length: 6 }, (_, i) =>
      '## DamageFormula ' + i + '\nDamageFormula').join('\n'));
  }
  const runtime = createWorkspaceRuntime({ dataDir: dir, knowledge });
  const kb = await knowledge.resolve(w.root, gateway);
  assert.ok(kb);
  const query = 'DamageFormula 分别如何处理';
  const web = await kb.search(query, 15);
  assert.equal(web.results.length, 6);
  const runner = new WorkspaceAnswerService({
    gateway: { async search() { throw Error('global'); } }, workspaces: runtime.store,
    sources: () => [], sections: undefined, documents: async () => kb, codeGraph: runtime.detector,
    dsh: { async answerWorkspace(input) {
      assert.equal(input.seeds?.length, 15);
      assert.deepEqual(input.seeds?.slice(0, 5).map(row => row.uri), web.results.slice(0, 5).map(row => row.uri));
      assert.equal(input.kbContext?.workspaceSeeds, undefined);
      const extra = await input.documentGateway!.search(query, 10, input.kbContext);
      assert.deepEqual(extra.results, web.results);
      return 'verified';
    } },
  });
  assert.equal((await runner.answerWorkspace({ workspace: w.root, query, source: 'workspace' })).text, 'verified');
});
