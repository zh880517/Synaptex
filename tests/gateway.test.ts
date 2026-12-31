import assert from 'node:assert/strict';
import test from 'node:test';

import { Gateway } from '../src/gateway.js';
import { OpenVikingClient } from '../src/kb/openviking.js';
import {
  existenceSubjectTokens,
  isExistenceQuestion,
  parseSections,
  tokenize,
} from '../src/kb/section.js';
import type { GatewayConfig, KbClient, KbDoc, SearchHit } from '../src/types.js';

// ---------------------------------------------------------------------------
// fixture：3 篇含 ##/### 的 KB 文档（纯内存，无网络、无文件、无第三方依赖）
// ---------------------------------------------------------------------------

const GM_URI = 'viking://resources/mlbb/battle/BattleShow/CodeLayer/Unity/GM.md';
const MMR_URI = 'viking://resources/mlbb/battle/BattleLogic/Match/MMR.md';
const LOADING_URI = 'viking://resources/mlbb/battle/BattleLoading/Flow.md';

const GM_DOC = `# BattleShow CodeLayer Unity GM

## GM 指令

战斗内 GM 指令通过 BattleGM 面板下发。

### 特效 GM 指令

特效 GM 指令支持 play_effect 与 stop_effect 两类操作，用于战斗内临时替换技能特效。

### 技能 GM 指令

技能 GM 指令可以修改技能冷却。

## 调试面板

调试面板显示帧率与实体数量。
`;

const MMR_DOC = `# 战斗匹配 MMR

## MMR 匹配机制

MMR 匹配按段位分数计算对手强度，匹配成功后进入战斗加载。

### 匹配超时重试

匹配超时后客户端重试同一队列。
`;

const LOADING_DOC = `# BattleLoading 流程

## 战斗加载

战斗加载分为资源预加载和场景切换两个阶段。

### 资源预加载

资源预加载阶段收集战斗所需的模型资源。

## 断线重连

断线重连会复用已加载的战斗资源。
`;

const FIXTURE_DOCS: readonly KbDoc[] = [
  { uri: GM_URI, score: 0.92, content: GM_DOC },
  { uri: LOADING_URI, score: 0.7, content: LOADING_DOC },
  { uri: MMR_URI, score: 0.61, content: MMR_DOC },
];

const DOCS_BY_URI = new Map<string, KbDoc>(FIXTURE_DOCS.map((doc) => [doc.uri, doc]));

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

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
};

function config(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return { ...BASE_CONFIG, ...overrides };
}

interface ClientCall {
  query: string;
  limit: number;
  readContent: boolean;
}

/** 内存 KbClient：不做任何 IO，同时记录 Gateway 下发的参数。 */
function staticClient(docs: readonly KbDoc[], calls: ClientCall[]): KbClient {
  return {
    async find(query, options) {
      calls.push({ query, limit: options.limit, readContent: options.readContent });
      return docs.map((doc) => ({ ...doc }));
    },
  };
}

function gatewayFor(overrides: Partial<GatewayConfig> = {}, docs: readonly KbDoc[] = FIXTURE_DOCS, calls: ClientCall[] = []): Gateway {
  return new Gateway({ client: staticClient(docs, calls), config: config(overrides) });
}

type FetchHandler = (url: string, init?: RequestInit) => Response;

function fetchStub(handler: FetchHandler): {
  impl: typeof fetch;
  requests: Array<{ url: string; init?: RequestInit }>;
} {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { impl, requests };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function docFor(uri: string): KbDoc {
  const doc = DOCS_BY_URI.get(uri);
  assert.ok(doc, `未知 uri：${uri}`);
  return doc;
}

/** 校验一条命中是“原文档 ##/### 标题逐字 + 正文前 200 字 snippet”的 section 指针。 */
function assertSectionHit(hit: SearchHit): void {
  assert.ok(typeof hit.uri === 'string' && hit.uri.length > 0);
  assert.ok(hit.heading.length > 0, 'section 指针必须带非空 heading');
  assert.ok(!hit.heading.includes('#'), 'heading 必须是原文标题文本，不含 # 标记');
  const doc = docFor(hit.uri);
  assert.ok(typeof doc.content === 'string', 'fixture 文档必须带 content');
  const headings = new Set(parseSections(hit.uri, doc.content).map((s) => s.heading));
  assert.ok(headings.has(hit.heading), `heading 必须逐字来自原文档：${hit.heading}`);
  assert.ok(hit.snippet.length <= 200, 'snippet 最长 200 字');
  assert.ok(!hit.snippet.includes('\n'), 'snippet 需去换行');
  assert.ok(Number.isFinite(hit.score));
  assert.ok(Number.isFinite(hit.lexical));
}

// ---------------------------------------------------------------------------
// 词面口径
// ---------------------------------------------------------------------------

test('tokenize：CJK bigram + Intl.Segmenter 词 + ASCII token', () => {
  const tokens = tokenize('特效 GM 指令');
  for (const expected of ['特效', '指令', 'gm']) assert.ok(tokens.has(expected), `缺 token ${expected}`);
  assert.ok(!tokens.has('特效指'), 'bigram 只在 CJK 连续段内切，不跨词');
  const mmr = tokenize('MMR 匹配');
  assert.ok(mmr.has('mmr'));
  assert.ok(mmr.has('匹配'));
});

// ---------------------------------------------------------------------------
// 1) 查询命中正确 heading
// ---------------------------------------------------------------------------

test('查询命中正确的 ### heading（section 粒度）', async () => {
  const calls: ClientCall[] = [];
  const response = await gatewayFor({}, FIXTURE_DOCS, calls).search('特效 GM 指令怎么下发？');
  assert.equal(response.degraded, false);
  assert.equal(response.error, undefined);
  assert.equal(response.query, '特效 GM 指令怎么下发？');
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  // 候选取数与 read_content 按 config 下发
  assert.deepEqual(call, { query: '特效 GM 指令怎么下发？', limit: 20, readContent: true });

  const top = response.results[0];
  assert.ok(top);
  assert.equal(top.uri, GM_URI);
  assert.equal(top.heading, '特效 GM 指令');
  assert.equal(top.rank, 1);
  assert.ok(top.score > 0 && top.lexical > 0);
  for (const hit of response.results) assertSectionHit(hit);
});

// ---------------------------------------------------------------------------
// 2) section 粒度 + 每篇文档数量受 maxPerDoc 限制
// ---------------------------------------------------------------------------

test('只返回 section 粒度，且每篇文档不超过 maxPerDoc 个 section', async () => {
  const strict = await gatewayFor({ maxPerDoc: 1 }).search('GM 指令');
  assert.equal(strict.degraded, false);
  assert.ok(strict.results.length >= 2, '多篇文档都应有命中');
  assert.equal(new Set(strict.results.map((hit) => hit.uri)).size, strict.results.length, 'maxPerDoc=1 时每篇最多 1 个 section');
  for (const hit of strict.results) assertSectionHit(hit);

  const relaxed = await gatewayFor({ maxPerDoc: 2 }).search('GM 指令');
  assert.ok(relaxed.results.length > strict.results.length, '放宽 maxPerDoc 应拿到更多 section');
  const counts = new Map<string, number>();
  for (const hit of relaxed.results) {
    assertSectionHit(hit);
    counts.set(hit.uri, (counts.get(hit.uri) ?? 0) + 1);
  }
  for (const count of counts.values()) assert.ok(count <= 2, '每篇文档最多 maxPerDoc 个 section');
  assert.equal(Math.max(...counts.values()), 2);
  assert.ok(relaxed.results.length <= BASE_CONFIG.topK, '结果数受 topK 约束');
  relaxed.results.forEach((hit, index) => assert.equal(hit.rank, index + 1));
});

// ---------------------------------------------------------------------------
// 3) 存在性负问题被 answerability gate 拦下
// ---------------------------------------------------------------------------

test('存在性负问题（ELO/MMR 算法）返回空结果', async () => {
  const question = 'KB 是否记录了 ELO/MMR 算法？';
  assert.equal(isExistenceQuestion(question), true);
  const subject = existenceSubjectTokens(question);
  assert.deepEqual([...subject].sort(), ['elo', 'mmr'], '问题主体应只剩 elo/mmr 两个内容词');

  const response = await gatewayFor().search(question);
  assert.equal(response.degraded, false);
  assert.deepEqual(response.results, []);

  // 阈值降到 0 等于关掉 gate：同一问题会返回 top-k，证明空结果来自 gate 而非检索为空
  const ungated = await gatewayFor({ existenceCoverage: 0 }).search(question);
  assert.equal(ungated.degraded, false);
  assert.ok(ungated.results.length > 0);
});

// ---------------------------------------------------------------------------
// 4) 普通问题不走 gate；正存在性问题放行
// ---------------------------------------------------------------------------

test('普通问题不受存在性 gate 影响；正存在性问题正常返回', async () => {
  const ordinary = 'MMR 匹配机制是什么？';
  assert.equal(isExistenceQuestion(ordinary), false);
  const ordinaryResponse = await gatewayFor().search(ordinary);
  assert.equal(ordinaryResponse.degraded, false);
  assert.ok(ordinaryResponse.results.length > 0);
  assert.ok(
    ordinaryResponse.results.some((hit) => hit.uri === MMR_URI && hit.heading === 'MMR 匹配机制'),
    '普通问题应命中 MMR 匹配机制 section',
  );
  for (const hit of ordinaryResponse.results) assertSectionHit(hit);

  const positive = 'KB 是否记录了 GM 指令？';
  assert.equal(isExistenceQuestion(positive), true);
  const positiveResponse = await gatewayFor().search(positive);
  assert.equal(positiveResponse.degraded, false);
  assert.ok(positiveResponse.results.length > 0, '主体被覆盖时应放行');
  assert.equal(positiveResponse.results[0]?.uri, GM_URI);

  // 同一“缺失主题”的普通问法不走 gate，说明空结果来自 gate 弃权而不是检索为空
  const notGated = 'ELO/MMR 算法是怎么实现的？';
  assert.equal(isExistenceQuestion(notGated), false);
  const notGatedResponse = await gatewayFor().search(notGated);
  assert.ok(notGatedResponse.results.length > 0);
});

// ---------------------------------------------------------------------------
// 配置项：minLexical 明确弃权
// ---------------------------------------------------------------------------

test('minLexical：最优 section 词面支撑不足时主动弃权', async () => {
  const query = 'MMR 匹配机制是什么？';
  const abstained = await gatewayFor({ minLexical: 0.99 }).search(query);
  assert.equal(abstained.degraded, false);
  assert.deepEqual(abstained.results, []);

  const kept = await gatewayFor({ minLexical: 0.4 }).search(query);
  assert.ok(kept.results.length > 0);
});

// ---------------------------------------------------------------------------
// 5) 无网络：OpenVikingClient 请求/响应契约（fetch 全为内存 stub）
// ---------------------------------------------------------------------------

test('OpenVikingClient：请求体、虚拟节点过滤、缺字段过滤、非 2xx 抛错', async () => {
  const { impl, requests } = fetchStub(() => jsonResponse({
    status: 'ok',
    result: {
      resources: [
        { uri: 'viking://resources/mlbb/battle/A.md', score: 0.8, content: '# A\n\n## X\n\n正文' },
        { uri: 'viking://resources/mlbb/battle/.abstract.md', score: 0.7, content: '摘要' },
        { uri: 'viking://resources/mlbb/battle/.overview.md', score: 0.6, content: '总览' },
        { uri: '   ', score: 0.5, content: '空 uri' },
        { uri: 'viking://resources/mlbb/battle/B.md', content: 123 },
        { uri: 'viking://resources/mlbb/battle/C.md', content: '## Y\n\n正文' },
        null,
      ],
    },
  }));
  const client = new OpenVikingClient({
    baseUrl: 'http://kb.local:1933/',
    kbUri: 'viking://resources/mlbb/battle',
    fetchImpl: impl,
  });
  const docs = await client.find('GM 指令', { limit: 7, readContent: true });

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.ok(request);
  assert.equal(request.url, 'http://kb.local:1933/api/v1/search/find');
  assert.equal(request.init?.method, 'POST');
  assert.deepEqual(request.init?.headers, { 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(String(request.init?.body)), {
    query: 'GM 指令',
    target_uri: 'viking://resources/mlbb/battle',
    limit: 7,
    read_content: true,
  });
  assert.deepEqual(
    docs.map((doc) => doc.uri),
    ['viking://resources/mlbb/battle/A.md', 'viking://resources/mlbb/battle/C.md'],
  );
  assert.equal(docs[0]?.score, 0.8);
  assert.equal(docs[1]?.score, 0, '缺 score 时兜底为 0');

  const { impl: failingFetch } = fetchStub(() => new Response('boom', { status: 502 }));
  const failingClient = new OpenVikingClient({
    baseUrl: 'http://kb.local:1933',
    kbUri: 'viking://resources/mlbb/battle',
    fetchImpl: failingFetch,
  });
  await assert.rejects(
    () => failingClient.find('GM 指令', { limit: 5, readContent: true }),
    /OpenViking HTTP 502/,
  );
});

test('OpenVikingClient：HTTP 200 但业务 status=error 不得静默当作空结果', async () => {
  const { impl } = fetchStub(() => jsonResponse({ status: 'error', message: 'upstream failed', result: { resources: [] } }));
  const client = new OpenVikingClient({
    baseUrl: 'http://kb.local:1933',
    kbUri: 'viking://resources/mlbb/battle',
    fetchImpl: impl,
  });
  await assert.rejects(
    () => client.find('GM 指令', { limit: 5, readContent: false }),
    /OpenViking find failed/,
  );
});

test('端到端：OpenVikingClient + Gateway 产出章节指针（无网络）', async () => {
  const { impl } = fetchStub(() => jsonResponse({
    status: 'ok',
    result: {
      resources: [
        { uri: GM_URI, score: 0.92, content: GM_DOC },
        { uri: MMR_URI, score: 0.61, content: MMR_DOC },
      ],
    },
  }));
  const client = new OpenVikingClient({
    baseUrl: 'http://kb.local:1933',
    kbUri: 'viking://resources/mlbb/battle',
    fetchImpl: impl,
  });
  const response = await new Gateway({ client, config: config() }).search('特效 GM 指令怎么下发？');
  assert.equal(response.degraded, false);
  assert.equal(response.results[0]?.heading, '特效 GM 指令');
  assert.equal(response.results[0]?.uri, GM_URI);
});

// ---------------------------------------------------------------------------
// 异常：不抛，收敛成 degraded 响应
// ---------------------------------------------------------------------------

test('Gateway 异常降级为 degraded 响应（不抛，含 error）', async () => {
  const failing: KbClient = {
    async find() {
      throw new Error('connect ECONNREFUSED 127.0.0.1:1933');
    },
  };
  const response = await new Gateway({ client: failing, config: config() }).search('GM 指令');
  assert.equal(response.degraded, true);
  assert.deepEqual(response.results, []);
  assert.equal(response.query, 'GM 指令');
  assert.match(response.error ?? '', /ECONNREFUSED/);
  assert.ok(response.latencyMs >= 0);

  // 真实链路：上游 5xx → OpenVikingClient 抛错 → Gateway 降级
  const { impl } = fetchStub(() => new Response('upstream boom', { status: 500 }));
  const client = new OpenVikingClient({
    baseUrl: 'http://kb.local:1933',
    kbUri: 'viking://resources/mlbb/battle',
    fetchImpl: impl,
  });
  const degraded = await new Gateway({ client, config: config() }).search('GM 指令');
  assert.equal(degraded.degraded, true);
  assert.match(degraded.error ?? '', /OpenViking HTTP 500/);
  assert.ok((degraded.error ?? '').length <= 300);
});
