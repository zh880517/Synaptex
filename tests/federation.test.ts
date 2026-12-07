/**
 * M1.3 T4 联邦合并 + FederatedGateway 单测。
 *
 * 全部使用内存 fake（FakeTool / FakeKb / FakeFederation），不触网、不落盘、不建临时目录。
 * 超时用例用真实定时器计时（plan §5.4：真实计时断言，不用假时钟）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Federation, FederatedGateway } from '../src/federation.js';
import type { FederationTool, GatewaySearchFunction } from '../src/federation.js';
import type {
  FederationResult,
  FederationRunner,
  GatewayRunner,
  MemorySearchOptions,
  SearchContext,
  SearchHit,
  SearchResponse,
  ToolHit,
} from '../src/types.js';

const QUERY = 'M1.3 记忆联邦怎么合并';

// ---------------------------------------------------------------------------
// fixtures：纯内存 fake（记录调用参数/时间，可失败/挂起/延迟）
// ---------------------------------------------------------------------------

interface RecordedCall {
  query: string;
  options: MemorySearchOptions;
  startedAt: number;
  finishedAt: number | undefined;
}

interface FakeTool extends FederationTool {
  calls: RecordedCall[];
}

function hit(entryId: string, score: number, extras: Partial<ToolHit> = {}): ToolHit {
  return { toolId: 'source', entryId, title: `title:${entryId}`, snippet: `snippet:${entryId}`, score, ...extras };
}

/** 内存 MemoryToolSource：记录每次 search 的下发参数与起止时间，可注入任意 handler。 */
function fakeTool(
  id: string,
  handler: (query: string, options: MemorySearchOptions) => ToolHit[] | Promise<ToolHit[]>,
  metadata: Partial<FederationTool> = {},
): FakeTool {
  const calls: RecordedCall[] = [];
  return {
    id,
    calls,
    ...metadata,
    async search(query, options) {
      const call: RecordedCall = { query, options, startedAt: performance.now(), finishedAt: undefined };
      calls.push(call);
      const hits = await handler(query, options);
      call.finishedAt = performance.now();
      return hits;
    },
  };
}

/** 永不结算的 pending promise（供单源超时用例；不持有定时器，不拖住进程）。 */
function hang(): Promise<ToolHit[]> {
  return new Promise<ToolHit[]>(() => {});
}

function delayedHits(ms: number, hits: readonly ToolHit[]): Promise<ToolHit[]> {
  return new Promise<ToolHit[]>((resolve) => {
    const timer = setTimeout(() => resolve([...hits]), ms);
    timer.unref?.();
  });
}

interface RecordedKbCall {
  query: string;
  topK: number | undefined;
  context: SearchContext | undefined;
}

interface FakeKb extends GatewayRunner {
  calls: RecordedKbCall[];
  response: SearchResponse;
}

/** 内存 GatewayRunner：返回固定响应（可延迟），记录下发参数。 */
function fakeKb(response: SearchResponse, delayMs = 0): FakeKb {
  const calls: RecordedKbCall[] = [];
  return {
    calls,
    response,
    async search(query, topK, context) {
      calls.push({ query, topK, context });
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs);
          timer.unref?.();
        });
      }
      return response;
    },
  };
}

const KB_RESULTS: SearchHit[] = [
  { uri: 'viking://kb/a.md', heading: 'A', rank: 1, score: 0.9, lexical: 0.8, snippet: 'A 摘要' },
  { uri: 'viking://kb/b.md', heading: 'B', rank: 2, score: 0.7, lexical: 0.6, snippet: 'B 摘要' },
];

function kbResponse(overrides: Partial<SearchResponse> = {}): SearchResponse {
  return {
    query: QUERY,
    results: KB_RESULTS.map((item) => ({ ...item })),
    latencyMs: 5,
    degraded: false,
    ...overrides,
  };
}

interface RecordedFederationCall {
  query: string;
  options: { project?: string };
}

interface FakeFederation extends FederationRunner {
  calls: RecordedFederationCall[];
}

function fakeFederation(
  handler: (
    query: string,
    options: { project?: string },
  ) => FederationResult | Promise<FederationResult>,
): FakeFederation {
  const calls: RecordedFederationCall[] = [];
  return {
    calls,
    async search(query, options) {
      calls.push({ query, options });
      return handler(query, options);
    },
  };
}

function federationResult(overrides: Partial<FederationResult> = {}): FederationResult {
  return {
    refs: [{ toolId: 'mem', entryId: 'viking://user/default/memories/cases/a.md', title: 'a', snippet: '摘要', score: 0.8 }],
    status: { tried: ['mem'], degraded: false },
    ...overrides,
  };
}

function entryIds(refs: readonly { entryId: string }[]): string[] {
  return refs.map((ref) => ref.entryId);
}

// ---------------------------------------------------------------------------
// A. Federation 合并算法
// ---------------------------------------------------------------------------

test('双源合并：score 降序、总上限 3、tried 为实际调用两项', async () => {
  const a = fakeTool('a', () => [hit('a1', 0.6), hit('a2', 0.5), hit('a3', 0.3)]);
  const b = fakeTool('b', () => [hit('b1', 0.95), hit('b2', 0.7), hit('b3', 0.2)]);
  const federation = new Federation({ tools: [a, b] });

  const { refs, status } = await federation.search(QUERY);

  assert.deepEqual(entryIds(refs), ['b1', 'b2', 'a1']);
  assert.deepEqual(refs.map((ref) => ref.score), [0.95, 0.7, 0.6]);
  assert.deepEqual(status, { tried: ['a', 'b'], degraded: false });
  assert.equal(Object.hasOwn(status, 'skipped'), false);
  assert.equal(Object.hasOwn(status, 'errors'), false);
  // 两源都真实被调用，且 query/limit/timeout 按契约下发。
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 1);
  assert.deepEqual(a.calls[0]?.query, QUERY.trim());
  assert.equal(a.calls[0]?.options.limit, 3);
  assert.equal(a.calls[0]?.options.timeoutMs, 800);
});

test('去重：同工具内重复 entryId 只保留高分；跨工具同 uri 属不同 key 不去重', async () => {
  const a = fakeTool('a', () => [hit('dup', 0.4), hit('dup', 0.85), hit('a-only', 0.2)]);
  const b = fakeTool('b', () => [hit('dup', 0.9)]);
  const federation = new Federation({ tools: [a, b] });

  const { refs } = await federation.search(QUERY);

  // a 的 dup 只留 0.85；b 的 dup 因 toolId 不同保留 → 共 3 条（0.9/0.85/0.2）。
  assert.deepEqual(
    refs.map((ref) => [ref.toolId, ref.entryId, ref.score]),
    [
      ['b', 'dup', 0.9],
      ['a', 'dup', 0.85],
      ['a', 'a-only', 0.2],
    ],
  );
});

test('per-tool quota：每源最多 quota 条；quota 缺省 = perToolLimit', async () => {
  const a = fakeTool('a', () => [hit('a1', 0.9), hit('a2', 0.8), hit('a3', 0.7)], { quota: 1 });
  const b = fakeTool('b', () => [hit('b1', 0.6), hit('b2', 0.5), hit('b3', 0.4)], { quota: 2 });
  const federation = new Federation({ tools: [a, b], maxRefs: 3 });

  const { refs } = await federation.search(QUERY);

  // a 贡献 1 条、b 贡献 2 条，总上限 3。
  assert.deepEqual(
    refs.map((ref) => [ref.toolId, ref.entryId]),
    [
      ['a', 'a1'],
      ['b', 'b1'],
      ['b', 'b2'],
    ],
  );
});

test('构造缺省：perToolLimit 跟随 maxRefs、timeoutMs 缺省 800、limit/timeout 下发给适配器', async () => {
  const a = fakeTool('a', () => []);
  const federation = new Federation({ tools: [a], maxRefs: 2 });
  await federation.search(QUERY);

  assert.equal(a.calls[0]?.options.limit, 2);
  assert.equal(a.calls[0]?.options.timeoutMs, 800);
});

test('同分稳定排序：工具配置顺序优先，再 entryId 字典序', async () => {
  const a = fakeTool('a', () => [hit('z', 0.5), hit('m', 0.5)]);
  const b = fakeTool('b', () => [hit('c', 0.5)]);
  const federation = new Federation({ tools: [a, b] });

  const { refs } = await federation.search(QUERY);

  // 同分：a 的两条按 entryId 字典序在前，b 在后；上限 3 全保留。
  assert.deepEqual(
    refs.map((ref) => [ref.toolId, ref.entryId]),
    [
      ['a', 'm'],
      ['a', 'z'],
      ['b', 'c'],
    ],
  );
});

test('非法命中被静默丢弃：缺 entryId/NaN score/缺 title/缺 snippet/null', async () => {
  const tool = fakeTool('a', () => [
    hit('ok', 0.9),
    { entryId: '', score: 0.8, title: 't', snippet: 's' },
    { entryId: 'nan', score: Number.NaN, title: 't', snippet: 's' },
    { entryId: 'inf', score: Number.POSITIVE_INFINITY, title: 't', snippet: 's' },
    { entryId: 'no-title', score: 0.7, snippet: 's' },
    { entryId: 'no-snippet', score: 0.6, title: 't' },
    null,
    'not-an-object',
  ] as unknown as ToolHit[]);
  const federation = new Federation({ tools: [tool] });

  const { refs, status } = await federation.search(QUERY);

  assert.deepEqual(entryIds(refs), ['ok']);
  assert.equal(status.degraded, false);
  // 非法条目不算源失败（degraded 不置位、errors 不出现）。
  assert.equal(Object.hasOwn(status, 'errors'), false);
});

test('ToolRef 只含契约字段：不泄漏正文/内部字段，entryId trim，toolId 取源 id', async () => {
  const tool = fakeTool('real-id', () => [
    {
      toolId: 'wrong-id',
      entryId: '  viking://user/default/memories/x.md  ',
      title: 't',
      snippet: 's',
      score: 0.5,
      content: 'BODY-SHOULD-NOT-LEAK',
      internal: 'secret',
    } as unknown as ToolHit,
  ]);
  const federation = new Federation({ tools: [tool] });

  const { refs } = await federation.search(QUERY);

  assert.equal(refs.length, 1);
  const ref = refs[0]!;
  assert.deepEqual(Object.keys(ref).sort(), ['entryId', 'score', 'snippet', 'title', 'toolId']);
  assert.equal(ref.toolId, 'real-id');
  assert.equal(ref.entryId, 'viking://user/default/memories/x.md');
  assert.equal(Object.hasOwn(ref, 'content'), false);
  assert.equal(Object.hasOwn(ref, 'internal'), false);
});

test('空工具集与空查询：refs=[]、tried=[]、零工具调用', async () => {
  const empty = new Federation({ tools: [] });
  assert.deepEqual(await empty.search(QUERY), { refs: [], status: { tried: [], degraded: false } });

  const tool = fakeTool('a', () => [hit('x', 0.9)]);
  const federation = new Federation({ tools: [tool] });
  assert.deepEqual(await federation.search('   '), { refs: [], status: { tried: [], degraded: false } });
  assert.equal(tool.calls.length, 0);
});

test('记忆工具并行调用：两个 60ms 延迟源的调用区间重叠，总耗时 < 串行下界', async () => {
  const DELAY_MS = 60;
  const a = fakeTool('a', () => delayedHits(DELAY_MS, [hit('a1', 0.5)]));
  const b = fakeTool('b', () => delayedHits(DELAY_MS, [hit('b1', 0.6)]));
  const federation = new Federation({ tools: [a, b] });

  const startedAt = performance.now();
  const { refs } = await federation.search(QUERY);
  const elapsed = performance.now() - startedAt;

  const aCall = a.calls[0];
  const bCall = b.calls[0];
  assert.ok(aCall !== undefined && bCall !== undefined);
  assert.ok(aCall.finishedAt !== undefined && bCall.finishedAt !== undefined);
  // 调用区间真实重叠 → 并行（串行时后一个 startedAt 必然晚于前一个 finishedAt）。
  assert.ok(aCall.startedAt < bCall.finishedAt, 'a 应在 b 结束前已启动');
  assert.ok(bCall.startedAt < aCall.finishedAt, 'b 应在 a 结束前已启动');
  assert.ok(elapsed < DELAY_MS * 2, `并行耗时 ${elapsed.toFixed(1)}ms 应低于串行下界 ${DELAY_MS * 2}ms`);
  assert.equal(refs.length, 2);
});

// ---------------------------------------------------------------------------
// B. 失败隔离 / 超时（真实计时）
// ---------------------------------------------------------------------------

test('单源超时：50ms 触发降级，另一源结果保留，errors 含 timeout after 50ms (slow)', async () => {
  const slow = fakeTool('slow', () => hang());
  const fast = fakeTool('fast', () => [hit('f1', 0.8)]);
  const federation = new Federation({ tools: [slow, fast], timeoutMs: 50 });

  const startedAt = performance.now();
  const { refs, status } = await federation.search(QUERY);
  const elapsed = performance.now() - startedAt;

  assert.ok(elapsed < 500, `超时用例应在 500ms 内返回，实际 ${elapsed.toFixed(1)}ms`);
  assert.ok(elapsed >= 45, '至少等满 50ms 超时窗口');
  assert.deepEqual(entryIds(refs), ['f1']);
  assert.equal(status.degraded, true);
  assert.deepEqual(status.tried, ['slow', 'fast']);
  assert.equal(status.errors?.length, 1);
  assert.match(status.errors?.[0] ?? '', /^slow: timeout after 50ms \(slow\)$/);
});

test('工具级 timeoutMs 覆盖联邦级缺省', async () => {
  const tool = fakeTool('mem', () => hang(), { timeoutMs: 40 });
  const federation = new Federation({ tools: [tool], timeoutMs: 800 });

  const { status } = await federation.search(QUERY);

  assert.equal(status.degraded, true);
  assert.match(status.errors?.[0] ?? '', /timeout after 40ms \(mem\)/);
});

test('单源 throw 与双源 throw：只进 federation.errors，不抛到上层', async () => {
  const bad = fakeTool('bad', () => {
    throw new Error('upstream 500');
  });
  const good = fakeTool('good', () => [hit('g1', 0.7)]);

  const single = await new Federation({ tools: [bad, good] }).search(QUERY);
  assert.deepEqual(entryIds(single.refs), ['g1']);
  assert.equal(single.status.degraded, true);
  assert.deepEqual(single.status.errors, ['bad: upstream 500']);

  const other = fakeTool('other', () => {
    throw new Error('socket closed');
  });
  const double = await new Federation({ tools: [bad, other] }).search(QUERY);
  assert.deepEqual(double.refs, []);
  assert.equal(double.status.degraded, true);
  assert.deepEqual(double.status.errors, ['bad: upstream 500', 'other: socket closed']);
  assert.deepEqual(double.status.tried, ['bad', 'other']);
});

test('errors 上限 10 条、单条截断 200 字符', async () => {
  const tools = Array.from({ length: 12 }, (_item, index) => fakeTool(`t${index}`, () => {
    throw new Error(index === 0 ? 'x'.repeat(500) : `boom ${index}`);
  }));
  const federation = new Federation({ tools });

  const { refs, status } = await federation.search(QUERY);

  assert.deepEqual(refs, []);
  assert.equal(status.degraded, true);
  assert.equal(status.tried.length, 12);
  assert.equal(status.errors?.length, 10);
  for (const message of status.errors ?? []) assert.ok(message.length <= 200, `错误信息超长: ${message.length}`);
  // 首条错误原文 500 个 x（非 ASCII 字符），截断到恰好 200 字符。
  assert.equal(status.errors?.[0]?.length, 200);
});

// ---------------------------------------------------------------------------
// C. project / scopeMap 过滤与 skip
// ---------------------------------------------------------------------------

test('scopeMap 命中：下传 project、条目继承 project；映射优先于 targetUri', async () => {
  const scoped = fakeTool(
    'scoped',
    () => [hit('m1', 0.9), hit('m2', 0.5, { project: 'explicit' })],
    { scopeMap: { mltrunk: 'viking://user/default/memories' }, targetUri: 'viking://fallback' },
  );
  const federation = new Federation({ tools: [scoped] });

  const { refs } = await federation.search(QUERY, { project: 'mltrunk' });

  assert.deepEqual(scoped.calls[0]?.options.project, 'mltrunk');
  assert.equal(scoped.calls[0]?.options.limit, 3);
  assert.deepEqual(
    refs.map((ref) => [ref.entryId, ref.project]),
    [
      ['m1', 'mltrunk'],
      ['m2', 'explicit'],
    ],
  );
});

test('scopeMap 未命中回退 targetUri：project 不下发、条目 project 省略', async () => {
  const tool = fakeTool('mem', () => [hit('g1', 0.7)], {
    scopeMap: { mltrunk: 'viking://user/default/memories' },
    targetUri: 'viking://user/default/memories/global',
  });
  const federation = new Federation({ tools: [tool] });

  const { refs, status } = await federation.search(QUERY, { project: 'other' });

  assert.equal(tool.calls[0]?.options.project, undefined);
  assert.deepEqual(status, { tried: ['mem'], degraded: false });
  assert.equal(refs[0]?.project, undefined);
});

test('未映射且无 targetUri / enabled=false：skip 且零调用', async () => {
  const scopedOnly = fakeTool('scoped-only', () => {
    throw new Error('must not be called');
  }, { scopeMap: { mltrunk: 'viking://user/default/memories' } });
  const disabled = fakeTool('disabled', () => {
    throw new Error('must not be called');
  }, { enabled: false, targetUri: 'viking://user/default/memories' });
  const fallback = fakeTool('fallback', () => [hit('f1', 0.6)], { targetUri: 'viking://user/default/memories' });
  const federation = new Federation({ tools: [scopedOnly, disabled, fallback] });

  const { refs, status } = await federation.search(QUERY, { project: 'unknown' });

  assert.equal(scopedOnly.calls.length, 0);
  assert.equal(disabled.calls.length, 0);
  assert.equal(fallback.calls.length, 1);
  assert.deepEqual(status, {
    tried: ['fallback'],
    skipped: ['scoped-only', 'disabled'],
    degraded: false,
  });
  assert.deepEqual(entryIds(refs), ['f1']);
});

test('无 target 元数据的工具照常调用（由适配器自行决定空结果）', async () => {
  const plain = fakeTool('plain', () => [hit('p1', 0.5)]);
  const federation = new Federation({ tools: [plain] });

  const { refs, status } = await federation.search(QUERY, { project: 'anything' });
  assert.equal(plain.calls.length, 1);
  assert.deepEqual(status, { tried: ['plain'], degraded: false });
  assert.equal(refs.length, 1);
});

// ---------------------------------------------------------------------------
// D. FederatedGateway：关闭态 / 跳过分支（同一对象、零额外键）
// ---------------------------------------------------------------------------

function countingFederation(): FakeFederation {
  return fakeFederation(() => {
    throw new Error('联邦不应被调用');
  });
}

test('enabled=false：返回内层同一响应对象，联邦零调用、零额外键', async () => {
  const kb = fakeKb(kbResponse());
  const federation = countingFederation();
  const gateway = new FederatedGateway({ gateway: kb, federation, enabled: false });

  const response = await gateway.search(QUERY);

  assert.equal(response, kb.response); // 严格引用相等
  assert.equal(federation.calls.length, 0);
  assert.deepEqual(Object.keys(response), ['query', 'results', 'latencyMs', 'degraded']);
});

test('请求级 context.federation=false：即使 enabled=true 也直接透传且零联邦调用', async () => {
  const kb = fakeKb(kbResponse());
  const federation = countingFederation();
  const gateway = new FederatedGateway({ gateway: kb, federation, enabled: true });

  const response = await gateway.search(QUERY, undefined, { federation: false });

  assert.equal(response, kb.response);
  assert.equal(federation.calls.length, 0);
});

test('请求级 context.federation=true 可覆盖配置级 enabled=false', async () => {
  const kb = fakeKb(kbResponse());
  const federation = fakeFederation(() => federationResult());
  const gateway = new FederatedGateway({ gateway: kb, federation, enabled: false });

  const response = await gateway.search(QUERY, undefined, { federation: true });

  assert.equal(federation.calls.length, 1);
  assert.equal(response.toolRefs?.length, 1);
  assert.deepEqual(response.federation, { tried: ['mem'], degraded: false });
});

test('enabled=true 但 tools 为空：透传同一对象、不得多加响应键', async () => {
  const kb = fakeKb(kbResponse());
  const gateway = new FederatedGateway({ gateway: kb, tools: [], enabled: true });

  const response = await gateway.search(QUERY);

  assert.equal(response, kb.response);
  assert.deepEqual(Object.keys(response), ['query', 'results', 'latencyMs', 'degraded']);
  assert.equal(Object.hasOwn(response, 'federation'), false);
  assert.equal(Object.hasOwn(response, 'toolRefs'), false);
});

test('KB degraded：不调用记忆工具，原对象返回', async () => {
  const response = kbResponse({ degraded: true, error: 'all sources failed' });
  const kb = fakeKb(response);
  const federation = countingFederation();
  const gateway = new FederatedGateway({ gateway: kb, federation, enabled: true });

  const result = await gateway.search(QUERY);

  assert.equal(result, response);
  assert.equal(federation.calls.length, 0);
});

test('KB no-source error（非 partial）：不调用记忆工具，原对象返回', async () => {
  const response = kbResponse({ error: 'no source for project/scopes: project=(none), scopes=project' });
  const kb = fakeKb(response);
  const federation = countingFederation();
  const gateway = new FederatedGateway({ gateway: kb, federation, enabled: true });

  const result = await gateway.search(QUERY);

  assert.equal(result, response);
  assert.equal(result.degraded, false);
  assert.equal(federation.calls.length, 0);
});

test('空查询：不调用记忆工具，原对象返回', async () => {
  const response = kbResponse({ query: '', results: [] });
  const kb = fakeKb(response);
  const federation = countingFederation();
  const gateway = new FederatedGateway({ gateway: kb, federation, enabled: true });

  const result = await gateway.search('   ');

  assert.equal(result, response);
  assert.equal(federation.calls.length, 0);
});

// ---------------------------------------------------------------------------
// E. FederatedGateway：开启态合并与 KB 隔离
// ---------------------------------------------------------------------------

test('正常开启：results/degraded 不变，只追加 toolRefs+federation，latency 含总耗时', async () => {
  const kbStart = performance.now();
  const kb = fakeKb(kbResponse(), 20);
  const federation = fakeFederation(() => federationResult());
  const gateway = new FederatedGateway({ gateway: kb, federation, enabled: true });

  const result = await gateway.search(QUERY, 5, { project: 'mltrunk' });
  const elapsed = performance.now() - kbStart;

  assert.notEqual(result, kb.response); // 开启态是新的响应对象
  assert.deepEqual(result.results, kb.response.results);
  assert.equal(result.degraded, false);
  assert.equal(result.partial, undefined);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.toolRefs, federationResult().refs);
  assert.deepEqual(result.federation, { tried: ['mem'], degraded: false });
  assert.ok(result.latencyMs >= 20, `latencyMs=${result.latencyMs} 应 ≥ KB 延迟 20ms`);
  assert.ok(result.latencyMs <= Math.ceil(elapsed) + 1);
  // 键顺序：KB 原键保持，toolRefs/federation 追加在尾部。
  assert.deepEqual(Object.keys(result), ['query', 'results', 'latencyMs', 'degraded', 'toolRefs', 'federation']);
  // 内层参数透传 + KB 原响应对象未被修改。
  assert.deepEqual(kb.calls, [{ query: QUERY, topK: 5, context: { project: 'mltrunk' } }]);
  assert.deepEqual(federation.calls, [{ query: QUERY, options: { project: 'mltrunk' } }]);
  assert.deepEqual(kb.response, kbResponse());
});

test('KB partial=true + error：联邦照常（KB partial/error 原值保留）', async () => {
  const response = kbResponse({ partial: true, error: 'source b failed' });
  const kb = fakeKb(response);
  const federation = fakeFederation(() => federationResult());
  const gateway = new FederatedGateway({ gateway: kb, federation, enabled: true });

  const result = await gateway.search(QUERY);

  assert.equal(result.partial, true);
  assert.equal(result.error, 'source b failed');
  assert.equal(result.degraded, false);
  assert.deepEqual(result.results, response.results);
  assert.equal(federation.calls.length, 1);
  assert.equal(result.toolRefs?.length, 1);
  assert.deepEqual(result.federation, { tried: ['mem'], degraded: false });
});

test('联邦全部失败：refs 省略、federation.degraded=true，KB 字段不变且不抛', async () => {
  const response = kbResponse();
  const kb = fakeKb(response);
  const federation = fakeFederation(() => ({
    refs: [],
    status: { tried: ['mem'], degraded: true, errors: ['mem: upstream 500'] },
  }));
  const gateway = new FederatedGateway({ gateway: kb, federation, enabled: true });

  const result = await gateway.search(QUERY);

  assert.deepEqual(result.results, response.results);
  assert.equal(result.degraded, false);
  assert.equal(result.error, undefined);
  assert.equal(Object.hasOwn(result, 'toolRefs'), false);
  assert.deepEqual(result.federation, { tried: ['mem'], degraded: true, errors: ['mem: upstream 500'] });
});

test('联邦执行器自身抛错：只降级联邦，KB 响应与结果不受影响', async () => {
  const response = kbResponse();
  const kb = fakeKb(response);
  const federation = fakeFederation(() => {
    throw new Error('merge bug');
  });
  const gateway = new FederatedGateway({ gateway: kb, federation, enabled: true });

  const result = await gateway.search(QUERY);

  assert.deepEqual(result.results, response.results);
  assert.equal(result.degraded, false);
  assert.equal(Object.hasOwn(result, 'toolRefs'), false);
  assert.deepEqual(result.federation, {
    tried: [],
    degraded: true,
    errors: ['federation: merge bug'],
  });
});

test('用 tools 自建 Federation 的端到端路径：双源合并 + 真实 status', async () => {
  const a = fakeTool('a', () => [hit('a1', 0.9), hit('a2', 0.4)]);
  const b = fakeTool('b', () => [hit('b1', 0.7)]);
  const kb = fakeKb(kbResponse());
  const gateway = new FederatedGateway({ gateway: kb, tools: [a, b], enabled: true });

  const result = await gateway.search(QUERY);

  assert.deepEqual(
    result.toolRefs?.map((ref) => [ref.toolId, ref.entryId]),
    [
      ['a', 'a1'],
      ['b', 'b1'],
      ['a', 'a2'],
    ],
  );
  assert.deepEqual(result.federation, { tried: ['a', 'b'], degraded: false });
});

test('gateway 可传同形 search 函数（非 GatewayRunner 实例）', async () => {
  const search: GatewaySearchFunction = async () => kbResponse();
  const federation = fakeFederation(() => federationResult());
  const gateway = new FederatedGateway({ gateway: search, federation, enabled: true });

  const result = await gateway.search(QUERY);

  assert.equal(result.toolRefs?.length, 1);
  assert.equal(federation.calls.length, 1);
});

test('warn 钩子：失败源每条一行 warning，成功时不打', async () => {
  const warnings: string[] = [];
  const failing = fakeFederation(() => ({
    refs: [],
    status: { tried: ['mem'], degraded: true, errors: ['mem: upstream 500', 'mem2: timeout'] },
  }));
  const failingGateway = new FederatedGateway({
    gateway: fakeKb(kbResponse()),
    federation: failing,
    enabled: true,
    warn: (message) => warnings.push(message),
  });
  await failingGateway.search(QUERY);
  assert.deepEqual(warnings, ['[federation] mem: upstream 500', '[federation] mem2: timeout']);

  const quiet: string[] = [];
  const okGateway = new FederatedGateway({
    gateway: fakeKb(kbResponse()),
    federation: fakeFederation(() => federationResult()),
    enabled: true,
    warn: (message) => quiet.push(message),
  });
  await okGateway.search(QUERY);
  assert.deepEqual(quiet, []);
});

// ---------------------------------------------------------------------------
// F. 构造参数防御性校验
// ---------------------------------------------------------------------------

test('Federation 构造参数防御性校验：范围/重复 id/非法 tools', () => {
  assert.throws(() => new Federation({ tools: [], maxRefs: 0 }), /maxRefs/);
  assert.throws(() => new Federation({ tools: [], perToolLimit: 11 }), /perToolLimit/);
  assert.throws(() => new Federation({ tools: [], timeoutMs: 10 }), /timeoutMs/);
  assert.throws(
    () => new Federation({ tools: [fakeTool('dup', () => []), fakeTool('dup', () => [])] }),
    /重复/,
  );
  assert.throws(
    () => new Federation({ tools: [{ id: 'no-search' } as unknown as FederationTool] }),
    /search/,
  );
});

test('FederatedGateway 构造参数校验：federation/tools 二选一、gateway 形状', () => {
  const kb = fakeKb(kbResponse());
  assert.throws(
    () => new FederatedGateway({ gateway: kb, federation: countingFederation(), tools: [] }),
    /二选一/,
  );
  assert.throws(() => new FederatedGateway({ gateway: kb }), /federation 或 tools/);
  assert.throws(
    () => new FederatedGateway({ gateway: { notSearch: true } as unknown as GatewayRunner, tools: [] }),
    /gateway/,
  );
});
