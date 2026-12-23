import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultConfig, DEFAULT_EMBEDDING, validateEmbedding } from '../src/config.js';
import { IndexStore } from '../src/index/store.js';
import { fillVectors } from '../src/kb/embedded-retrieval.js';
import { embedBatch } from '../src/kb/embeddings.js';
import { documentVersion } from '../src/kb/pointer.js';
import { parseSections } from '../src/kb/section.js';
import { startService } from '../src/service/index.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const go = { reasoningEffort: 'auto' as const, baseUrl: 'https://opencode.ai/inference/go/openai/v1', apiKeyEnv: 'OPENCODE_API_KEY', model: 'kimi-k3' };
const local = { provider: 'openai' as const, baseUrl: 'http://127.0.0.1:1234/v1', model: 'tiny' };

function sandbox(t: TestContext) {
  const dir = makeTempDir('model-settings-');
  const secret = createMemorySecretStore('synthetic-existing');
  const presets = new Map<string, typeof secret>();
  const start = () => startService({
    dataDir: dir, host: '127.0.0.1', port: 0, lockFile: null, log: null,
    info: () => {}, error: () => {}, secretStore: secret,
    presetStore: slot => {
      if (!presets.has(slot)) presets.set(slot, createMemorySecretStore());
      return presets.get(slot)!;
    },
  });
  const config = defaultConfig();
  config.llm!.apiKeyEnv = 'SYNAPTEX_FIXTURE_OLD_KEY';
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  t.after(() => cleanupTempDir(dir));
  return { dir, start, secret, presets };
}

test('OpenCode Go 直接发最小问答，切换、测试、重启和清除不混用原服务的密钥', async t => {
  const { dir, start, secret, presets } = sandbox(t);
  const calls: { url: string; auth: string | null; body: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init.headers).get('authorization'), body: String(init.body) });
    return Response.json({ choices: [{ message: { content: 'OK' } }] });
  });
  let service = await start();
  try {
    assert.equal((await service.llm.test({ ...go, apiKey: 'test-go' })).ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, go.baseUrl + '/chat/completions');
    assert.equal(JSON.parse(calls[0]!.body).model, go.model);
    assert.equal(calls[0]?.auth, 'Bearer test-go');
    assert.equal(service.llm.view().model, 'deepseek-flash');
    await service.llm.test({ baseUrl: 'http://127.0.0.1:8080/v1', apiKeyEnv: 'STRATA_API_KEY', model: 'fixture' });
    assert.equal(calls.at(-1)?.auth, null);
    await assert.rejects(service.llm.test({ baseUrl: 'https://example.org/v1', apiKeyEnv: 'STRATA_API_KEY' }), /回环/);
    await assert.rejects(service.llm.save({ ...go, baseUrl: 'https://example.org/v1' }), /重新填写密钥/);
    await assert.rejects(service.llm.save({ ...go, model: 'opencode-go/test' }), /前缀/);
    await service.llm.save({ ...go, apiKey: 'saved-go' });
    assert.equal(await secret.get(), 'synthetic-existing');
    assert.equal(await presets.get('opencode-go')?.get(), 'saved-go');
    for (const file of ['config.json', 'dsh-profile/cordis.patch.yml']) {
      const text = readFileSync(path.join(dir, file), 'utf8');
      assert.ok(text.includes(go.baseUrl));
      assert.doesNotMatch(text, /saved-go|synthetic-existing/);
    }
    await service.close();
    service = await start();
    assert.equal(service.llm.view().model, go.model);
    await service.llm.test();
    assert.equal(calls.at(-1)?.auth, 'Bearer saved-go');
    await service.llm.clearKey();
    assert.equal(await presets.get('opencode-go')?.get(), undefined);
    assert.equal(await secret.get(), 'synthetic-existing');
  } finally { await service.close(); }
});

test('本机向量仅允许回环，兼容协议按 index 排序，不接受错维、重复行或重定向', async t => {
  for (const baseUrl of ['https://example.com/v1', 'http://user@127.0.0.1', 'http://127.0.0.1/?key=none']) {
    assert.throws(() => validateEmbedding({ ...local, baseUrl }), /本机/);
  }
  const config = validateEmbedding({ ...local, dimensions: 2 });
  const data = [{ index: 1, embedding: [0, 2] }, { index: 0, embedding: [3, 0] }];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, local.baseUrl + '/embeddings');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).has('authorization'), false);
    return Response.json({ data });
  });
  const run = () => embedBatch(config, ['a', 'b'], AbortSignal.timeout(1000));
  assert.deepEqual((await run()).map(row => [...row]), [[1, 0], [0, 1]]);
  data[0]!.embedding.push(1);
  await assert.rejects(run(), /格式/);
  data[0]!.embedding.pop();
  data[0]!.index = 0;
  await assert.rejects(run(), /格式/);
});

test('旧 BGE 索引直接复用，换同维模型隔离迟到的批次，重新生成保留全文与章节指针', async t => {
  const dir = makeTempDir('model-switch-');
  const file = path.join(dir, 'index.db');
  const store = new IndexStore(file);
  t.after(() => { store.close(); cleanupTempDir(dir); });
  const index = store.embedded;
  const uri = 'markdown://a/doc.md';
  const text = '## 车辆\n发动机';
  store.upsertDocument(uri, documentVersion(text), null, text.length, text, parseSections(uri, text), 'a', 'a', 'origin');
  index.sync('a', 'origin');
  const first = index.missing('a', 'origin', 1)[0]!;
  index.save([{ ...first, vector: new Float32Array(1024).fill(1) }]);
  const db = new DatabaseSync(file);
  try { db.exec('DROP TABLE embedded_model'); } finally { db.close(); }
  index.configure(DEFAULT_EMBEDDING);
  assert.equal(index.coverage('a', 'origin').indexed, 1);
  index.configure({ ...DEFAULT_EMBEDDING, model: 'new' });
  let resolve!: (vectors: Float32Array[]) => void;
  const promise = new Promise<Float32Array[]>(done => { resolve = done; });
  const old = fillVectors(index, 'a', 'origin', undefined, () => promise);
  index.configure({ ...DEFAULT_EMBEDDING, model: 'next' });
  resolve([new Float32Array(1024).fill(1)]);
  assert.equal(await old, 'fulltext');
  assert.equal(index.coverage('a', 'origin').indexed, 0);
  assert.equal(index.search('a', 'origin', '发动机')[0]?.sectionId, first.sectionId);
});

test('向量设置 HTTP 贯通共享库和工作区，测试不保存，离线降级，暂停恢复，重建和重启', async t => {
  const { start, dir } = sandbox(t);
  const root = makeTempDir('project-', dir);
  const docs = makeTempDir('docs-', root);
  mkdirSync(path.join(root, '.synaptex'));
  writeFileSync(path.join(root, '.synaptex/config.json'), JSON.stringify({ version: 1, include: ['**/*.md'] }));
  writeFileSync(path.join(docs, 'a.md'), '## Engine\nCar');
  const realFetch = globalThis.fetch;
  let count = 0;
  let offline = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === local.baseUrl + '/embeddings') {
      count++;
      if (offline) throw Error('offline');
      const { input } = JSON.parse(String(init.body));
      return Response.json({ data: input.map((_: string, index: number) => ({ index, embedding: [1, 0, 0] })) });
    }
    if (url.endsWith('/api/embed')) throw Error('no Ollama in test');
    return realFetch(url, init);
  });
  let service = await start();
  const api = async (route: string, method = 'GET', body?: object, status = 200) => {
    const response = await realFetch(service.url + '/api/' + route, {
      method, headers: { 'content-type': 'application/json', 'x-synaptex-request': '1' }, body: JSON.stringify(body),
    });
    const reply = await response.json() as {
      digest: string; config: typeof DEFAULT_EMBEDDING; dimensions: number;
      lastRequest?: { ok: boolean }; coverage: Array<{ indexed: number }>; embeddedRetrieval: [{ mode: string }];
    };
    assert.equal(response.status, status, JSON.stringify(reply));
    return reply;
  };
  const route = 'settings/embedding';
  const view = () => api(route);
  const save = async (fields: object, status = 200) =>
    api(route, 'PUT', { expectedDigest: (await view()).digest, ...fields }, status);
  const search = async () => (await api('workspace-docs/search', 'POST', { workspace: root, query: 'Engine' })).embeddedRetrieval[0].mode;
  const ready = async () => {
    for (let n = 0; n < 100; n++) {
      const { coverage } = await view();
      if (coverage.length === 2 && coverage.every((item: { indexed: number }) => item.indexed === 1)) return;
      await delay(30);
    }
    assert.fail('共享库与工作区向量未补齐');
  };
  try {
    const initial = await view();
    assert.deepEqual(initial.config, DEFAULT_EMBEDDING);
    await api(route + '/test', 'POST', { ...local, apiKey: 'reject' }, 400);
    await api(route + '/test', 'POST', { ...local, baseUrl: 'https://example.org' }, 400);
    assert.equal((await api(route + '/test', 'POST', local)).dimensions, 3);
    assert.deepEqual(await view(), initial);
    await save({ mode: 'fulltext' });
    await api(route, 'PUT', { mode: 'hybrid', expectedDigest: initial.digest }, 409);
    await api('settings/sources', 'PUT', { mode: 'multi', expectedDigest: (await view()).digest, defaultProject: 'test',
      sources: [{ id: 'book', baseUrl: 'local://markdown', kbUri: docs, project: 'test', scope: 'project', enabled: true }] });
    await api('index/rebuild', 'POST', {});
    assert.equal(await search(), 'fulltext');
    await save(local);
    assert.equal((await view()).config.mode, 'fulltext');
    await save({ mode: 'hybrid' });
    await ready();
    assert.equal(await search(), 'hybrid');
    assert.equal((await view()).lastRequest?.ok, true);
    offline = true;
    await save({ ...local, model: 'broken' }, 400);
    assert.equal((await view()).config.model, 'tiny');
    assert.equal(await search(), 'fulltext');
    assert.equal((await view()).lastRequest?.ok, false);
    offline = false;
    await save({ mode: 'fulltext' });
    const calls = count;
    assert.equal(await search(), 'fulltext');
    assert.equal(count, calls);
    await save({ mode: 'hybrid' });
    assert.equal(count, calls);
    await save({ rebuild: true });
    await ready();
    assert.ok(count >= calls + 3);
    await service.close();
    service = await start();
    assert.equal(await search(), 'hybrid');
    await ready();
    assert.equal((await view()).config.revision, 1);
  } finally { await service.close(); }
});
