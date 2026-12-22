import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { rebuildIndexForSources } from '../src/index/build.js';
import { IndexStore } from '../src/index/store.js';
import { embedLocal } from '../src/kb/embedded-retrieval.js';
import { MARKDOWN_URL } from '../src/kb/markdown.js';
import { sourceOrigin } from '../src/kb/pointer.js';
import { buildGateway, resolveGatewayScope } from '../src/service/assemble.js';
import type { KbSourceConfig } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

function fixture(t: TestContext) {
  const dir = makeTempDir('kb-hybrid-');
  const store = new IndexStore(path.join(dir, 'index.db'));
  t.after(() => { store.close(); cleanupTempDir(dir); });
  const sources = ['a', 'b', 'off'].map((id): KbSourceConfig => ({
    id, kbUri: makeTempDir('markdown-', dir), baseUrl: MARKDOWN_URL, project: 'project',
    enabled: id !== 'off', scope: 'project',
  }));
  const config = { ...defaultConfig(), sources, defaultProject:'project' };
  const gateway = buildGateway(config, resolveGatewayScope(config), store);
  const rebuild = () => rebuildIndexForSources({ sources, store });
  return { store, sources, gateway, rebuild };
}

function model(t: TestContext, handle: (input: string[]) => number[][]) {
  const calls: string[][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/embed');
    assert.equal(init.redirect, 'error');
    const { input, model } = JSON.parse(String(init.body));
    assert.equal(model, 'bge-m3');
    calls.push(input);
    return Response.json({ embeddings: handle(input) });
  });
  return calls;
}

const vector = (slot: number) => Array.from({ length: 1024 }, (_, i) => i === slot ? 2 : 0);

test('目录源只索引启用范围，语义命中无共同词，查询向量在已选源之间复用', async t => {
  const { gateway, sources, rebuild } = fixture(t);
  const calls = model(t, inputs => inputs.map(s => vector(/发动机|动力/.test(s) ? 1 : 0)));
  for (const source of sources) writeFileSync(path.join(source.kbUri, 'doc.md'), '## 车辆\n发动机异响\n## 轮胎\n检查气压');
  const built = await rebuild();
  assert.deepEqual(built.sources.map(s=>s.retrievalMode), ['hybrid','hybrid']);
  assert.equal(calls.length, 2);
  await rebuild();
  assert.equal(calls.length, 2);
  const found = await gateway.search('动力故障', 2);
  assert.equal(calls.length, 3);
  assert.deepEqual(found.results.map(r=>[r.heading, r.source]), [['车辆','a'], ['车辆','b']]);
  const scoped = await gateway.search('动力故障', 1, {workspaceScope:{sourceIds:['b'],includeGlobal:false}});
  assert.equal(scoped.results[0]?.uri, 'markdown://b/doc.md');
  assert.deepEqual(scoped.embeddedRetrieval, [{sourceId:'b',mode:'hybrid'}]);
  await gateway.search('动力故障', 2, {workspaceScope:{sourceIds:['off'],includeGlobal:false}});
  assert.equal(calls.length, 4);
});

test('部分批次离线时整库仍走全文，重建只补缺，查询时断网也能命中', async t => {
  const { gateway, sources, rebuild, store } = fixture(t);
  const source = sources[0]!;
  writeFileSync(path.join(source.kbUri, 'guide.md'), Array.from({length:9},(_,i)=>'## part_'+i+'\n正文').join('\n'));
  let available = false;
  const calls = model(t, inputs => {
    if (!available && inputs.length < 8) throw Error('offline');
    return inputs.map(()=>vector(0));
  });
  assert.equal((await rebuild()).sources[0]?.retrievalMode, 'fulltext');
  assert.equal(store.embedded.missing(source.id, sourceOrigin(source), 12).length, 1);
  const search = () => gateway.search('part_8', 1, {workspaceScope:{sourceIds:['a'],includeGlobal:false}});
  assert.equal((await search()).results[0]?.heading, 'part_8');
  assert.deepEqual(calls.map(c=>c.length), [8,1]);
  available = true;
  assert.equal((await rebuild()).sources[0]?.retrievalMode, 'hybrid');
  assert.equal((await search()).embeddedRetrieval?.[0]?.mode, 'hybrid');
  available = false;
  const found = await search();
  assert.equal(found.results[0]?.heading, 'part_8');
  assert.equal(found.embeddedRetrieval?.[0]?.mode, 'fulltext');
  assert.deepEqual(calls.map(c=>c.length), [8,1,1,1,1]);
});

test('本地向量响应校验批次、维度和非零长度，归一化后用于内积', async t => {
  const replies = [[], [[1]], [vector(-1)], [vector(1)]];
  model(t, () => replies.shift()!);
  const request = () => embedLocal(['测试'], AbortSignal.timeout(1000));
  await assert.rejects(request(), /条数/);
  await assert.rejects(request(), /格式/);
  await assert.rejects(request(), /长度/);
  assert.equal((await request())[0]![1], 1);
});
