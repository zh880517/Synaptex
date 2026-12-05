import assert from 'node:assert/strict';
import test from 'node:test';

import { Gateway } from '../src/gateway.js';
import type { GatewayConfig, KbClient, KbDoc, KbSource, SectionStore, SourceScope } from '../src/types.js';

// ---------------------------------------------------------------------------
// fixture：纯内存 fake client（无网络/无文件），A/B 分别属于不同 project，
// global 跨项目可见。内容刻意相同，便于验证 globalWeight 对分数的唯一影响。
// ---------------------------------------------------------------------------

const QUERY = '特效 GM 指令怎么下发？';
const GM_HEADING = '特效 GM 指令';
const GM_BODY = '特效 GM 指令支持 play_effect 与 stop_effect 两类操作，用于战斗内临时替换技能特效。';

const A_URI = 'viking://resources/proj-a/GameMode.md';
const A2_URI = 'viking://resources/proj-a/GameMode2.md';
const B_URI = 'viking://resources/proj-b/GameMode.md';
const G_URI = 'viking://resources/global/GameMode.md';
const SHARED_URI = 'viking://resources/shared/GameMode.md';

const BASE_CONFIG: GatewayConfig = {
  topK: 5,
  candidateLimit: 20,
  maxPerDoc: 2,
  docWeight: 0.45,
  lexWeight: 0.55,
  headingBonus: 0.15,
  bodyBonus: 0.03,
  existenceCoverage: 0.8,
  minLexical: 0,
  globalWeight: 0.9,
  globalQuota: 2,
  sourceTimeoutMs: 5_000,
};

function config(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return { ...BASE_CONFIG, ...overrides };
}

function doc(uri: string, score: number, heading = GM_HEADING, body = GM_BODY): KbDoc {
  return { uri, score, content: `# ${uri}\n\n## ${heading}\n\n${body}\n` };
}

interface ClientCall {
  query: string;
  limit: number;
  readContent: boolean;
}

interface FakeClient extends KbClient {
  calls: ClientCall[];
}

/** 内存 KbClient：记录每次 find 的下发参数，可模拟失败/超时。 */
function fakeClient(
  docs: readonly KbDoc[],
  options: { fail?: Error; hang?: boolean } = {},
): FakeClient {
  const calls: ClientCall[] = [];
  return {
    calls,
    async find(query, findOptions) {
      calls.push({ query, limit: findOptions.limit, readContent: findOptions.readContent });
      if (options.fail) throw options.fail;
      if (options.hang) return new Promise<KbDoc[]>(() => {});
      return docs.map((item) => ({ ...item }));
    },
  };
}

function source(
  id: string,
  project: string,
  scope: SourceScope,
  client: KbClient,
  enabled?: boolean,
): KbSource {
  return { id, project, scope, client, ...(enabled === undefined ? {} : { enabled }) };
}

/** 标准三源：A(mltrunk/project)、B(other/project)、global(global)。 */
function threeSources(overrides: {
  aDocs?: readonly KbDoc[];
  bDocs?: readonly KbDoc[];
  globalDocs?: readonly KbDoc[];
  aEnabled?: boolean;
} = {}): { sources: KbSource[]; a: FakeClient; b: FakeClient; global: FakeClient } {
  const a = fakeClient(overrides.aDocs ?? [doc(A_URI, 0.8)]);
  const b = fakeClient(overrides.bDocs ?? [doc(B_URI, 0.95)]);
  const global = fakeClient(overrides.globalDocs ?? [doc(G_URI, 0.85)]);
  return {
    sources: [
      source('a', 'mltrunk', 'project', a, overrides.aEnabled),
      source('b', 'other', 'project', b),
      source('global', 'mltrunk', 'global', global),
    ],
    a,
    b,
    global,
  };
}

// ---------------------------------------------------------------------------
// 1) source 选择与 fanout
// ---------------------------------------------------------------------------

test('多 source：默认 project 只 fanout A/global，B 不调用也不返回', async () => {
  const { sources, a, b, global } = threeSources();
  const gateway = new Gateway({ sources, defaultProject: 'mltrunk', config: config() });
  const response = await gateway.search(QUERY);

  assert.equal(response.degraded, false);
  assert.equal(response.partial, undefined);
  assert.deepEqual(response.sources, ['a', 'global'], '只列出实际参与检索的 source');
  assert.equal(a.calls.length, 1, 'A 应被调用一次');
  assert.equal(global.calls.length, 1, 'global 应被调用一次');
  assert.equal(b.calls.length, 0, 'B 属于其他 project，不得调用');
  assert.ok(response.results.some((hit) => hit.uri === A_URI));
  assert.ok(response.results.some((hit) => hit.uri === G_URI));
  assert.ok(response.results.every((hit) => hit.uri !== B_URI));
  // 多 source 命中带归属字段
  for (const hit of response.results) {
    assert.ok(hit.source === 'a' || hit.source === 'global', `source 字段异常：${String(hit.source)}`);
    assert.ok(hit.scope === 'project' || hit.scope === 'global');
    assert.equal(hit.project, 'mltrunk');
  }
});

test('多 source：context.project 覆盖 defaultProject', async () => {
  const { sources, a, b, global } = threeSources();
  const gateway = new Gateway({ sources, defaultProject: 'mltrunk', config: config() });
  const response = await gateway.search(QUERY, undefined, { project: 'other' });

  assert.equal(response.degraded, false);
  assert.deepEqual(response.sources, ['b', 'global']);
  assert.equal(a.calls.length, 0, 'A 不属于 other，不得调用');
  assert.equal(b.calls.length, 1);
  assert.equal(global.calls.length, 1);
  assert.ok(response.results.some((hit) => hit.uri === B_URI));
  assert.ok(response.results.every((hit) => hit.uri !== A_URI));
});

test('scopes=[project]：不调用 global，结果不含 global', async () => {
  const { sources, a, b, global } = threeSources();
  const gateway = new Gateway({ sources, defaultProject: 'mltrunk', config: config() });
  const response = await gateway.search(QUERY, undefined, { scopes: ['project'] });

  assert.equal(response.degraded, false);
  assert.equal(global.calls.length, 0, 'scopes=[project] 不得调用 global');
  assert.equal(b.calls.length, 0);
  assert.equal(a.calls.length, 1);
  assert.ok(response.results.some((hit) => hit.uri === A_URI));
  assert.ok(response.results.every((hit) => hit.uri !== G_URI));
});

test('scopes=[global]：只调用 global', async () => {
  const { sources, a, global } = threeSources();
  const gateway = new Gateway({ sources, defaultProject: 'mltrunk', config: config() });
  const response = await gateway.search(QUERY, undefined, { scopes: ['global'] });

  assert.equal(response.degraded, false);
  assert.equal(a.calls.length, 0, 'scopes=[global] 不得调用 project source');
  assert.equal(global.calls.length, 1);
  assert.ok(response.results.length > 0);
  assert.ok(response.results.every((hit) => hit.uri === G_URI));
});

test('无匹配 source：返回空结果 + error，degraded=false 且不发起 find', async () => {
  const { sources, a, b, global } = threeSources();
  const gateway = new Gateway({ sources, config: config() });
  const response = await gateway.search(QUERY, undefined, { project: 'nope', scopes: ['project'] });

  assert.equal(response.degraded, false);
  assert.deepEqual(response.results, []);
  assert.match(response.error ?? '', /no source for project\/scopes/);
  assert.match(response.error ?? '', /project=nope/);
  assert.equal(response.sources, undefined);
  assert.equal(a.calls.length + b.calls.length + global.calls.length, 0);
});

test('enabled=false 的 source 不调用；未写 enabled 视为启用', async () => {
  const disabled = fakeClient([doc(A_URI, 0.99)]);
  const enabledByDefault = fakeClient([doc(A2_URI, 0.8)]);
  const { b, global } = threeSources();
  const sources: KbSource[] = [
    source('a-off', 'mltrunk', 'project', disabled, false),
    source('a', 'mltrunk', 'project', enabledByDefault),
    source('b', 'other', 'project', b),
    source('global', 'mltrunk', 'global', global),
  ];
  const gateway = new Gateway({ sources, defaultProject: 'mltrunk', config: config() });
  const response = await gateway.search(QUERY);

  assert.equal(disabled.calls.length, 0, 'disabled source 不得调用');
  assert.equal(enabledByDefault.calls.length, 1);
  assert.equal(b.calls.length, 0);
  assert.deepEqual(response.sources, ['a', 'global']);
  assert.ok(response.results.every((hit) => hit.uri !== A_URI));
  assert.ok(response.results.some((hit) => hit.uri === A2_URI));
});

// ---------------------------------------------------------------------------
// 2) global weight / quota / uri 去重
// ---------------------------------------------------------------------------

test('globalWeight：同一文档内容下 global 命中分数 = project × 0.9', async () => {
  // 两份文档内容与 doc score 完全一致，唯一差异是 source scope。
  const { sources } = threeSources({
    aDocs: [doc(A_URI, 0.8)],
    globalDocs: [doc(G_URI, 0.8)],
  });
  const gateway = new Gateway({
    sources,
    defaultProject: 'mltrunk',
    config: config({ globalQuota: 5 }),
  });
  const response = await gateway.search(QUERY);

  const projectHit = response.results.find((hit) => hit.uri === A_URI);
  const globalHit = response.results.find((hit) => hit.uri === G_URI);
  assert.ok(projectHit && globalHit, 'project 与 global 命中都应保留');
  assert.equal(projectHit.source, 'a');
  assert.equal(projectHit.scope, 'project');
  assert.equal(globalHit.source, 'global');
  assert.equal(globalHit.scope, 'global');
  // 两份文档 score/内容完全一致：唯一差异是 globalWeight=0.9
  assert.ok(globalHit.score < projectHit.score, 'global 应被降权');
  assert.ok(
    Math.abs(globalHit.score - projectHit.score * 0.9) < 1e-5,
    `global score 应为 project×0.9，实际 ${globalHit.score} vs ${projectHit.score}`,
  );
  // 降权后 project 命中排在 global 前
  const projectRank = response.results.findIndex((hit) => hit.uri === A_URI);
  const globalRank = response.results.findIndex((hit) => hit.uri === G_URI);
  assert.ok(projectRank < globalRank, '并列内容时 project 命中应排在前');
});

test('globalQuota：global 最多保留 2 条，其余名额给 project', async () => {
  const aDocs = [
    doc(`${A_URI}?1`, 0.4),
    doc(`${A_URI}?2`, 0.4),
    doc(`${A_URI}?3`, 0.4),
    doc(`${A_URI}?4`, 0.4),
  ];
  const globalDocs = [
    doc(`${G_URI}?1`, 1),
    doc(`${G_URI}?2`, 1),
    doc(`${G_URI}?3`, 1),
    doc(`${G_URI}?4`, 1),
    doc(`${G_URI}?5`, 1),
  ];
  const { sources } = threeSources({ aDocs, globalDocs });
  const gateway = new Gateway({
    sources,
    defaultProject: 'mltrunk',
    config: config({ topK: 4, globalQuota: 2, globalWeight: 0.9 }),
  });
  const response = await gateway.search(QUERY);

  assert.equal(response.degraded, false);
  assert.equal(response.results.length, 4);
  const globalHits = response.results.filter((hit) => hit.scope === 'global');
  const projectHits = response.results.filter((hit) => hit.scope === 'project');
  assert.equal(globalHits.length, 2, 'global 命中不得超过 globalQuota=2');
  assert.equal(projectHits.length, 2, '其余名额应给 project');
  response.results.forEach((hit, index) => assert.equal(hit.rank, index + 1, 'rank 需连续重排'));
});

test('globalQuota：有可用 project source 时多个 global source 合计仍 ≤ quota', async () => {
  const aDocs = [
    doc(`${A_URI}?1`, 0.4),
    doc(`${A_URI}?2`, 0.4),
    doc(`${A_URI}?3`, 0.4),
    doc(`${A_URI}?4`, 0.4),
  ];
  const globalA = [doc(`${G_URI}?a1`, 1), doc(`${G_URI}?a2`, 1), doc(`${G_URI}?a3`, 1)];
  const globalB = [doc(`${G_URI}?b1`, 1), doc(`${G_URI}?b2`, 1), doc(`${G_URI}?b3`, 1)];
  const sources = [
    source('a', 'mltrunk', 'project', fakeClient(aDocs)),
    source('g1', 'mltrunk', 'global', fakeClient(globalA)),
    source('g2', 'mltrunk', 'global', fakeClient(globalB)),
  ];
  const gateway = new Gateway({
    sources,
    defaultProject: 'mltrunk',
    config: config({ topK: 5, globalQuota: 2 }),
  });
  const response = await gateway.search(QUERY);

  assert.equal(response.degraded, false);
  assert.equal(response.results.length, 5);
  assert.equal(response.results.filter((hit) => hit.scope === 'global').length, 2, 'quota 按 global 合计计数');
});

test('globalQuota 仅在存在可用 project source 时施加：scopes=[global] 不限 global 条数', async () => {
  const globalA = fakeClient([
    doc(`${G_URI}?a1`, 0.9),
    doc(`${G_URI}?a2`, 0.8),
    doc(`${G_URI}?a3`, 0.7),
  ]);
  const globalB = fakeClient([
    doc(`${G_URI}?b1`, 0.9),
    doc(`${G_URI}?b2`, 0.8),
    doc(`${G_URI}?b3`, 0.7),
  ]);
  const sources = [
    source('a', 'mltrunk', 'project', fakeClient([doc(A_URI, 1)])),
    source('g1', 'mltrunk', 'global', globalA),
    source('g2', 'mltrunk', 'global', globalB),
  ];
  const gateway = new Gateway({ sources, defaultProject: 'mltrunk', config: config({ topK: 5 }) });
  const response = await gateway.search(QUERY, undefined, { scopes: ['global'] });

  assert.equal(response.degraded, false);
  assert.equal(response.results.length, 5, '无可用 project source 时 global 不受 globalQuota 限制');
  assert.ok(response.results.every((hit) => hit.scope === 'global'));
  assert.deepEqual(response.sources, ['g1', 'g2']);
});

test('globalQuota 仅在存在可用 project source 时施加：project 全部失败时 global 不限', async () => {
  const a = fakeClient([], { fail: new Error('a down') });
  const global = fakeClient([
    doc(`${G_URI}?1`, 1),
    doc(`${G_URI}?2`, 1),
    doc(`${G_URI}?3`, 1),
    doc(`${G_URI}?4`, 1),
    doc(`${G_URI}?5`, 1),
  ]);
  const sources = [
    source('a', 'mltrunk', 'project', a),
    source('global', 'mltrunk', 'global', global),
  ];
  const gateway = new Gateway({
    sources,
    defaultProject: 'mltrunk',
    config: config({ topK: 5, globalQuota: 2 }),
  });
  const response = await gateway.search(QUERY);

  assert.equal(response.degraded, false);
  assert.equal(response.partial, true);
  assert.equal(response.results.length, 5, 'project source 全失败时不该把 global 限制在 quota=2');
  assert.ok(response.results.every((hit) => hit.scope === 'global'));
});

test('uri 去重：同 uri 出现在 project 与 global 时保留 project 归属', async () => {
  const globalDocs = [doc(SHARED_URI, 0.8), doc(G_URI, 0.7)];
  const { sources } = threeSources({ aDocs: [doc(SHARED_URI, 0.8)], globalDocs });
  const gateway = new Gateway({
    sources,
    defaultProject: 'mltrunk',
    config: config({ globalQuota: 5 }),
  });
  const response = await gateway.search(QUERY);

  const shared = response.results.filter((hit) => hit.uri === SHARED_URI);
  assert.equal(shared.length, 1, '同 uri 只能出现一次');
  assert.equal(shared[0]?.source, 'a', 'project 优先，global 重复丢弃');
  assert.equal(shared[0]?.scope, 'project');
  assert.ok(response.results.some((hit) => hit.uri === G_URI), 'global 独有 uri 仍应保留');
});

// ---------------------------------------------------------------------------
// 3) 失败三态：单 source 旧语义 / 全部失败 / partial
// ---------------------------------------------------------------------------

test('单 source 失败：保持旧语义 degraded=true，无 partial/sources', async () => {
  const legacy = new Gateway({
    client: fakeClient([], { fail: new Error('connect ECONNREFUSED 127.0.0.1:1933') }),
    config: config(),
  });
  const response = await legacy.search(QUERY);

  assert.equal(response.degraded, true);
  assert.deepEqual(response.results, []);
  assert.match(response.error ?? '', /ECONNREFUSED/);
  assert.equal(response.partial, undefined);
  assert.equal(response.sources, undefined);
});

test('多 source 全部失败：degraded=true，error 汇总各 source', async () => {
  const a = fakeClient([], { fail: new Error('a down') });
  const global = fakeClient([], { fail: new Error('global down') });
  const sources = [source('a', 'mltrunk', 'project', a), source('global', 'mltrunk', 'global', global)];
  const gateway = new Gateway({ sources, defaultProject: 'mltrunk', config: config() });
  const response = await gateway.search(QUERY);

  assert.equal(response.degraded, true);
  assert.deepEqual(response.results, []);
  assert.match(response.error ?? '', /all sources failed/);
  assert.match(response.error ?? '', /a: a down/);
  assert.match(response.error ?? '', /global: global down/);
  assert.deepEqual(response.sources, ['a', 'global']);
  assert.equal(response.partial, undefined, '全部失败时不标 partial');
});

test('多 source 部分失败：degraded=false + partial=true + error', async () => {
  const a = fakeClient([doc(A_URI, 0.8)]);
  const global = fakeClient([], { fail: new Error('global down') });
  const sources = [source('a', 'mltrunk', 'project', a), source('global', 'mltrunk', 'global', global)];
  const gateway = new Gateway({ sources, defaultProject: 'mltrunk', config: config() });
  const response = await gateway.search(QUERY);

  assert.equal(response.degraded, false);
  assert.equal(response.partial, true);
  assert.match(response.error ?? '', /partial source failure/);
  assert.match(response.error ?? '', /global: global down/);
  assert.ok(response.results.some((hit) => hit.uri === A_URI));
  assert.deepEqual(response.sources, ['a', 'global']);
});

test('单 source 超时：算该 source 失败（多 source 下其他结果保留并 partial）', async () => {
  const a = fakeClient([doc(A_URI, 0.8)]);
  const hanging = fakeClient([], { hang: true });
  const sources = [source('a', 'mltrunk', 'project', a), source('slow', 'mltrunk', 'global', hanging)];
  const gateway = new Gateway({
    sources,
    defaultProject: 'mltrunk',
    config: config({ sourceTimeoutMs: 20 }),
  });
  const response = await gateway.search(QUERY);

  assert.equal(response.degraded, false);
  assert.equal(response.partial, true);
  assert.match(response.error ?? '', /timeout after 20ms/);
  assert.ok(response.results.some((hit) => hit.uri === A_URI));
});

test('单 source 超时（唯一 source）：degraded=true', async () => {
  const hanging = fakeClient([], { hang: true });
  const gateway = new Gateway({ client: hanging, config: config({ sourceTimeoutMs: 20 }) });
  const response = await gateway.search(QUERY);

  assert.equal(response.degraded, true);
  assert.deepEqual(response.results, []);
  assert.match(response.error ?? '', /timeout after 20ms/);
});

// ---------------------------------------------------------------------------
// 4) 多 source + 索引：缺 section 的候选按各自 source 回源补读
// ---------------------------------------------------------------------------

test('多 source：缺 section 的候选用所属 source 的 readContent 补读', async () => {
  const reads: Array<{ source: string; uri: string }> = [];
  const aClient: KbClient = {
    async find() {
      return [{ uri: A_URI, score: 0.8 }];
    },
    // A 的文档在索引里，不应走 readContent。
    async readContent(uri: string) {
      reads.push({ source: 'a', uri });
      throw new Error('不该回源补读');
    },
  };
  const globalClient: KbClient = {
    async find() {
      return [{ uri: G_URI, score: 0.8 }];
    },
    async readContent(uri: string) {
      reads.push({ source: 'global', uri });
      return `# global\n\n## ${GM_HEADING}\n\n${GM_BODY}\n`;
    },
  };
  const sectionsStore: SectionStore = {
    getSections(uri) {
      if (uri !== A_URI) return null;
      return [{ uri: A_URI, heading: GM_HEADING, level: 2, text: GM_BODY }];
    },
  };
  const sources = [
    source('a', 'mltrunk', 'project', aClient),
    source('global', 'mltrunk', 'global', globalClient),
  ];
  const gateway = new Gateway({
    sources,
    defaultProject: 'mltrunk',
    config: config(),
    sections: sectionsStore,
  });
  const response = await gateway.search(QUERY);

  assert.equal(response.degraded, false);
  assert.deepEqual(reads, [{ source: 'global', uri: G_URI }], '只对索引缺 section 的文档回源，且用所属 source 的 client');
  const aHit = response.results.find((hit) => hit.uri === A_URI);
  const globalHit = response.results.find((hit) => hit.uri === G_URI);
  assert.ok(aHit && globalHit);
  assert.equal(aHit.source, 'a');
  assert.equal(globalHit.source, 'global');
});

// ---------------------------------------------------------------------------
// 5) 旧单 client 构造：输出逐字不变
// ---------------------------------------------------------------------------

test('旧单 client：构造/search 结果与 M1.1 一致（无 source/sources/partial）', async () => {
  const legacy = new Gateway({ client: fakeClient([doc(A_URI, 0.9)]), config: config() });
  const response = await legacy.search(QUERY);

  assert.equal(response.degraded, false);
  assert.equal(response.partial, undefined);
  assert.equal(response.sources, undefined);
  assert.equal(Object.hasOwn(response, 'sources'), false, '单 source 不得出现 sources 键');
  const hit = response.results[0];
  assert.ok(hit);
  assert.deepEqual(
    Object.keys(hit).sort(),
    ['heading', 'lexical', 'rank', 'score', 'snippet', 'uri'],
    '单 source 命中不得新增 source/project/scope 字段',
  );
  assert.equal(hit.uri, A_URI);

  // topK 参数语义不变
  const limited = await legacy.search(QUERY, 1);
  assert.equal(limited.results.length, 1);

  // 同样的 client/docs 用「单 source sources 构造」，结果逐字相同
  const sourced = new Gateway({
    sources: [source('a', 'mltrunk', 'project', fakeClient([doc(A_URI, 0.9)]))],
    defaultProject: 'mltrunk',
    config: config(),
  });
  const sourcedResponse = await sourced.search(QUERY);
  assert.deepEqual(sourcedResponse.results, response.results);
  assert.equal(sourcedResponse.sources, undefined);
  assert.equal(sourcedResponse.partial, undefined);
});

test('单 source：client 返回的 source/project/scope 字段不泄漏到 SearchHit', async () => {
  // 自定义 client 可能在 doc 上自带归属字段；单 source 输出必须剥离，保持逐字不变。
  const leaking: KbDoc = {
    ...doc(A_URI, 0.9),
    sourceId: 'leak',
    project: 'leak-project',
    scope: 'global',
  };
  const legacyKeys = ['heading', 'lexical', 'rank', 'score', 'snippet', 'uri'];

  const legacy = new Gateway({ client: fakeClient([leaking]), config: config() });
  const legacyResponse = await legacy.search(QUERY);
  const legacyHit = legacyResponse.results[0];
  assert.ok(legacyHit);
  assert.deepEqual(Object.keys(legacyHit).sort(), legacyKeys);
  assert.equal(Object.hasOwn(legacyHit, 'source'), false);
  assert.equal(Object.hasOwn(legacyHit, 'project'), false);
  assert.equal(Object.hasOwn(legacyHit, 'scope'), false);

  const sourced = new Gateway({
    sources: [source('a', 'mltrunk', 'project', fakeClient([leaking]))],
    defaultProject: 'mltrunk',
    config: config(),
  });
  const sourcedResponse = await sourced.search(QUERY);
  const sourcedHit = sourcedResponse.results[0];
  assert.ok(sourcedHit);
  assert.deepEqual(Object.keys(sourcedHit).sort(), legacyKeys);
  assert.equal(sourcedResponse.sources, undefined);
});

test('Gateway 构造：client 与 sources 必须二选一', () => {
  const client = fakeClient([]);
  const sources = [source('a', 'mltrunk', 'project', fakeClient([]))];
  assert.throws(
    () => new Gateway({ client, sources, config: config() }),
    /client 与 sources 只能二选一/,
  );
  assert.throws(
    () => new Gateway({ config: config() }),
    /需要 client 或 sources/,
  );
  assert.throws(
    () => new Gateway({ sources: [], config: config() }),
    /sources 不能为空/,
  );
  assert.throws(() => new Gateway({ client } as never), /需要 config/);
});
