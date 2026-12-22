import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { Gateway, type GatewayOptions } from '../src/gateway.js';
import { buildIndex } from '../src/index/build.js';
import { IndexStore } from '../src/index/store.js';
import { OpenVikingClient } from '../src/kb/openviking.js';
import { documentVersion, lookup, pointer } from '../src/kb/pointer.js';
import { parseSections } from '../src/kb/section.js';
import type { KbClient, KbSource } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

function fixture(t: TestContext) {
  const dir = makeTempDir('retrieval-');
  const file = path.join(dir, 'index.db');
  const store = new IndexStore(file);
  t.after(() => {
    store.close();
    cleanupTempDir(dir);
  });
  const reads: string[] = [];
  const query = store.searchLocal.bind(store);
  store.searchLocal = (...args) => {
    reads.push(args[0]);
    return query(...args);
  };
  const write = (id: string, uri: string, content: string, version = documentVersion(content)) =>
    store.upsertDocument(uri, version, null, content.length, content, parseSections(uri, content), id, id, id + '-origin');
  const gateway = (sources: KbSource[], localRetrieval?: GatewayOptions['localRetrieval']) =>
    new Gateway({ config: { ...defaultConfig().gateway, globalQuota: 1 }, sources, sections: store,
      defaultProject: 'a', localRetrieval });
  return { file, store, write, gateway, reads };
}

const uri = 'viking://parcel/shared.md';
const offline: KbClient['find'] = async () => { throw new Error('offline'); };
function source(id: string, find = offline): KbSource {
  return { id, origin: id + '-origin', client: { find }, project: id, scope: 'project' };
}

test('默认和单独的 hybrid 均不接管远端故障，fallback 也不接管正常空结果', async t => {
  const { gateway, write, reads } = fixture(t);
  write('a', uri, '## 配置\n本地检索词典');
  for (const options of [undefined, { hybrid: true }]) {
    const result = await gateway([source('a')], options).search('检索');
    assert.deepEqual(result.results, []);
    assert.equal(result.degraded, true);
    assert.equal(result.error, 'offline');
    assert.equal(result.localRetrieval, undefined);
  }
  for (const options of [{ fallback: true }, { hybrid: true, fallback: true }]) {
    const empty = await gateway([source('a', async () => [])], options).search('检索');
    assert.equal(empty.degraded, false);
    assert.equal(empty.results.length, 0);
    assert.equal(empty.localRetrieval, undefined);
  }
  assert.deepEqual(reads, []);
});

test('OpenViking 访问拒绝、已移除不回退，服务端故障可恢复', async t => {
  const { store, reads } = fixture(t);
  let status = 403;
  const client = new OpenVikingClient({
    baseUrl: 'https://test.invalid', kbUri: 'viking://parcel',
    fetchImpl: async () => new Response('failed', { status }),
  });
  const content = '## 测试\n库存盘点';
  store.upsertDocument(uri, documentVersion(content), null, content.length, content,
    parseSections(uri, content), 'default', '', client.origin);
  const gateway = new Gateway({
    client, config: defaultConfig().gateway, sections: store, localRetrieval: { fallback: true },
  });
  for (status of [401, 403, 404, 410]) {
    const result = await gateway.search('库存');
    assert.equal(result.degraded, true);
    assert.deepEqual(result.results, []);
  }
  assert.deepEqual(reads, []);
  status = 503;
  const recovered = await gateway.search('库存');
  assert.equal(recovered.results.length, 1);
  assert.equal(recovered.partial, true);
  assert.match(recovered.error!, /503/);
});

test('find 超时只回退该源，保留成功来源与原始超时信息', async t => {
  const { store, write, reads } = fixture(t);
  write('a', uri, '## 本地\n超时处理');
  write('g', uri, '## 正常\n超时处理');
  const gateway = new Gateway({
    config: { ...defaultConfig().gateway, sourceTimeoutMs: 15 },
    sources: [source('a', () => new Promise(() => {})),
      { ...source('g', async () => [{ uri, score: 0.9 }]), scope: 'global' }],
    defaultProject: 'a', sections: store, localRetrieval: { fallback: true },
  });
  const result = await gateway.search('超时');
  assert.equal(result.results.length, 2);
  assert.equal(result.partial, true);
  assert.match(result.error!, /timeout/);
  assert.deepEqual(reads, ['a']);
});

test('断网时只对可用来源回退，保留错误、来源、时间及精确重名章节', async t => {
  const { gateway, write, reads } = fixture(t);
  write('a', uri, '## 配置\n不要使用旧配置\n## 配置\n本地检索功能');
  write('b', uri, '## 配置\n跨组检索');
  write('disabled', uri, '## 配置\n禁用检索');
  write('g', uri, '## 配置\n全局检索');
  const sources = [
    source('a'), source('b'), { ...source('disabled'), project: 'a', enabled: false },
    { ...source('g', async () => []), scope: 'global' as const },
  ];
  const client = gateway(sources, { fallback: true });
  const result = await client.search('检索');
  assert.deepEqual(reads, ['a']);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0]!.source, 'a');
  assert.equal(result.degraded, false);
  assert.equal(result.partial, true);
  assert.match(result.error!, /a: offline/);
  const [status] = result.localRetrieval!;
  assert.equal(status!.mode, 'fallback');
  assert.equal(status!.sourceId, 'a');
  assert.ok(status!.oldestFetchedAt > 0 && status!.newestFetchedAt <= Date.now());
  assert.equal(lookup(client.sectionsFor(), uri, pointer(result.results[0]!))?.text, '本地检索功能');

  const group = { workspaceScope: { sourceIds: ['b', 'disabled'], includeGlobal: false } };
  const other = await client.search('检索', 5, group);
  assert.deepEqual(reads, ['a', 'b']);
  assert.equal(other.results[0]!.snippet, '跨组检索');
  assert.equal(lookup(client.sectionsFor(group), uri, pointer(result.results[0]!)), undefined);
  const none = await client.search('检索', 5, { workspaceScope: { sourceIds: [], includeGlobal: false } });
  assert.deepEqual(none.results, []);
  assert.deepEqual(reads, ['a', 'b']);
});

test('全源失败命中后标为 partial，必要证据缺失时不把故障伪装为空结果', async t => {
  const { gateway, write } = fixture(t);
  write('a', uri, '## 温度\n上限为 8 度');
  const client = gateway([source('a')], { fallback: true });
  const found = await client.search('温度');
  assert.equal(found.degraded, false);
  assert.equal(found.partial, true);
  assert.equal(found.results.length, 1);
  assert.equal(found.localRetrieval![0]!.sourceId, 'a');
  assert.match(found.error!, /offline/);
  for (const query of ['温度传感器是否支持温度报警和高速旋转模式？', '未命中']) {
    const missing = await client.search(query);
    assert.equal(missing.degraded, true);
    assert.deepEqual(missing.results, []);
    assert.match(missing.error!, /offline/);
  }
});

test('拒绝旧解析版本、已过期索引、地址变更和外部连接写入的旧行', async t => {
  const { gateway, write, file } = fixture(t);
  const client = gateway([source('a')], { fallback: true, maxAgeMs: 60_000 });
  write('a', uri, '## 配置\n检索', 'sections-v1:old');
  assert.equal((await client.search('检索')).degraded, true);
  write('a', uri, '## 配置\n检索');
  assert.equal((await client.search('检索')).results.length, 1);
  const changed = gateway([{ ...source('a'), origin: 'other' }], { fallback: true });
  assert.equal((await changed.search('检索')).degraded, true);
  assert.equal((await client.search('检索')).results.length, 1);
  const external = new DatabaseSync(file);
  try {
    assert.equal(external.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'ft%'").get(), undefined);
    external.exec('UPDATE documents SET fetched_at=1');
    const expired = await client.search('检索');
    assert.equal(expired.degraded, true);
    assert.deepEqual(expired.results, []);
    assert.equal(expired.localRetrieval, undefined);
  } finally {
    external.close();
  }
});

test('重建更新、删除、清理来源后，旧章节即时失效，派生缓存可重建', async t => {
  const { gateway, store, write } = fixture(t);
  let content = '## 词典\nReader.sync 的旧值';
  const client = gateway([source('a')], { fallback: true });
  const rebuild = () => buildIndex({
    find: offline, listFiles: async () => content ? [{ uri, size: content.length, modTime: null }] : [],
    readContent: async () => content,
  }, store, { sourceId: 'a', origin: 'a-origin' });
  await rebuild();
  const first = (await client.search('旧值')).results[0]!;
  assert.ok(first.sectionId);
  content = '## 词典\n模块更新至 C++ 版本';
  await rebuild();
  assert.equal((await client.search('旧值')).degraded, true);
  const next = (await client.search('C++')).results[0]!;
  assert.notEqual(next.sectionId, first.sectionId);
  content = '';
  await rebuild();
  assert.equal((await client.search('C++')).degraded, true);
  write('a', uri, '## 索引\n重新构建');
  assert.equal((await client.search('构建')).results.length, 1);
  store.deleteSourcesNotIn(['b']);
  assert.equal((await client.search('构建')).degraded, true);
});

test('FTS5 不可用时保留原始远端结果、单源错误和降级语义', async t => {
  const { gateway, store, write } = fixture(t);
  write('a', uri, '## 主流程\n东西交接');
  store.searchLocal = () => { throw new Error('no such module: fts5'); };
  const found = await gateway([source('a', async () => [{ uri, score: 0.7 }])], { hybrid: true }).search('主流程');
  assert.equal(found.results[0]!.snippet, '东西交接');
  assert.equal(found.degraded, false);
  assert.equal(found.localRetrieval, undefined);
  const failed = await gateway([source('a')], { fallback: true }).search('主流程');
  assert.equal(failed.error, 'offline');
  assert.equal(failed.degraded, true);
});

test('混合召回按章节消重，重名与跨源同 URI 保留，沿用 global 配额和精排', async t => {
  const { gateway, write } = fixture(t);
  write('a', uri, '## 冷库温度\n第一份温度\n## 冷库温度\n第二份温度');
  write('a', 'only-local', '## 温度\n温度的补充');
  write('g', uri, '## 温度\n全局温度\n## 温度\n另一份全局温度');
  const duplicated = async () => [{ uri, score: 42 }, { uri, score: 0 }];
  const client = gateway([source('a', duplicated), { ...source('g', duplicated), scope: 'global' }], { hybrid: true });
  const result = await client.search('温度', 6);
  assert.equal(result.results.length, 4);
  assert.equal(result.results.filter(h => h.scope === 'global').length, 1);
  const common = result.results.filter(h => h.source === 'a' && h.uri === uri);
  assert.equal(common.length, 2);
  assert.notEqual(common[0]!.sectionId, common[1]!.sectionId);
  assert.ok(result.results.some(h => h.uri === 'only-local'));
  assert.ok(result.results.every(h => h.score < 2), '不直接相加远端高分');
  assert.equal(result.localRetrieval!.length, 2);
});

test('仅本地对照不调用远端，查询中的 FTS 操作符不会变成表达式', async t => {
  let calls = 0;
  const { gateway, write } = fixture(t);
  write('a', uri, '## 配置\n切换 sync-index.ts 和测量数值 503');
  const client = gateway([source('a', async () => { calls++; return []; })], { localOnly: true });
  const result = await client.search('sync-index.ts " 503 - :* )');
  assert.equal(result.results[0]?.uri, uri);
  assert.equal(result.localRetrieval![0]!.mode, 'localOnly');
  assert.deepEqual((await client.search('(:*)')).results, []);
  assert.equal(calls, 0);
});
