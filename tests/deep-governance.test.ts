import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEEP_ANSWER_TIMEOUT_CAP_MS,
  DEFAULT_TOOL_TIMEOUT_MS,
  DshAnswerer,
  SEARCH_TOPK_CAP,
  cachedSearchPayload,
  clampSearchTopK,
  resolveAnswerTimeoutMs,
  shouldCacheSearch,
  toolTimeoutResult,
} from '../src/answer/dsh-answerer.js';
import { ToolState } from '../src/answer/tool-state.js';

// 这些是 deep 工具治理的纯逻辑：不 boot DSH，直接构造 DshAnswerer 并截获 registerTools 注册的工具，
// 验证默认值、超时收敛、TOOL_TIMEOUT、缓存命中与 degraded 不缓存。

type FakeSearchResponse = {
  query: string;
  results: Array<{ uri: string; heading: string; rank: number; score: number; lexical: number; snippet: string }>;
  latencyMs: number;
  degraded: boolean;
  partial?: boolean;
  error?: string;
};

interface Harness {
  state: ToolState;
  tools: Map<string, any>;
  calls: Array<{ query: string; topK?: number }>;
}

/** 构造 DshAnswerer + 捕获 knowledge_search/knowledge_expand 的工具定义（不 boot DSH）。 */
async function makeHarness(
  searchImpl: (query: string, topK?: number) => Promise<FakeSearchResponse>,
  options: { toolTimeoutMs?: number; sections?: any } = {},
): Promise<Harness> {
  const calls: Array<{ query: string; topK?: number }> = [];
  const tools = new Map<string, any>();
  const state = new ToolState({ maxToolCalls: 6, maxSearchCalls: 4, maxExpandCalls: 2 });
  const answerer = new DshAnswerer({
    gateway: {
      search: async (query: string, topK?: number) => {
        calls.push({ query, topK });
        return searchImpl(query, topK);
      },
    },
    sections: options.sections,
    toolTimeoutMs: options.toolTimeoutMs,
    useTools: true,
    log: () => undefined,
  });
  const agentCtx = {
    tools: {
      register: (tool: any) => { tools.set(tool.name, tool); },
      schemas: () => [],
      restrict: () => undefined,
    },
  };
  await (answerer as any).registerTools(agentCtx, state, true);
  return { state, tools, calls };
}

/** 网关 SearchHit 形状（含 rank/lexical）。 */
const HEALTHY_HIT = {
  uri: 'viking://kb/a#H',
  heading: 'H',
  rank: 1,
  score: 1,
  lexical: 0.8,
  snippet: '片段',
};

/** knowledge_search 返回给 agent 的裁剪后结果形状（tool payload 只保留 uri/heading/snippet/score）。 */
const HEALTHY_RESULT = {
  uri: HEALTHY_HIT.uri,
  heading: HEALTHY_HIT.heading,
  snippet: HEALTHY_HIT.snippet,
  score: HEALTHY_HIT.score,
};

test('deep 治理常量：工具超时 8s、deep 总超时封顶 15s、topK 上限 10', () => {
  assert.equal(DEFAULT_TOOL_TIMEOUT_MS, 8_000);
  assert.equal(DEEP_ANSWER_TIMEOUT_CAP_MS, 15_000);
  assert.equal(SEARCH_TOPK_CAP, 10);
});

test('resolveAnswerTimeoutMs：deep 封顶 15s，fast 保持原 timeout', () => {
  // deep：config 默认 30s、runtime 缺省 180s 都被压到 15s。
  assert.equal(resolveAnswerTimeoutMs(30_000, true), 15_000);
  assert.equal(resolveAnswerTimeoutMs(180_000, true), 15_000);
  // deep：调用方给更小的 timeout 时不放大。
  assert.equal(resolveAnswerTimeoutMs(10_000, true), 10_000);
  // fast：完全不变。
  assert.equal(resolveAnswerTimeoutMs(180_000, false), 180_000);
  assert.equal(resolveAnswerTimeoutMs(30_000, false), 30_000);
});

test('clampSearchTopK：默认 8、范围 1~10', () => {
  assert.equal(clampSearchTopK(undefined), 8);
  assert.equal(clampSearchTopK(0), 1);
  assert.equal(clampSearchTopK(-3), 1);
  assert.equal(clampSearchTopK(5.7), 5);
  assert.equal(clampSearchTopK(10), 10);
  assert.equal(clampSearchTopK(20), 10);
  assert.equal(clampSearchTopK(99), 10);
  assert.equal(clampSearchTopK(Number.NaN), 8);
});

test('shouldCacheSearch：只有完整、非 degraded、非 partial、无 error 且非空结果可写缓存', () => {
  assert.equal(shouldCacheSearch({ degraded: false, partial: false, error: undefined, resultCount: 1 }), true);
  assert.equal(shouldCacheSearch({ degraded: true, partial: false, error: undefined, resultCount: 1 }), false);
  assert.equal(shouldCacheSearch({ degraded: false, partial: true, error: undefined, resultCount: 1 }), false);
  assert.equal(shouldCacheSearch({ degraded: false, partial: false, error: 'source failed', resultCount: 1 }), false);
  assert.equal(shouldCacheSearch({ degraded: false, partial: false, error: undefined, resultCount: 0 }), false);
});

test('toolTimeoutResult：返回 TOOL_TIMEOUT JSON 而不是抛异常', () => {
  const parsed = JSON.parse(toolTimeoutResult()) as { error?: string; instruction?: string };
  assert.deepEqual(Object.keys(parsed).sort(), ['error', 'instruction']);
  assert.equal(parsed.error, 'TOOL_TIMEOUT');
  assert.equal(typeof parsed.instruction, 'string');
  assert.ok((parsed.instruction ?? '').length > 0);
});

test('cachedSearchPayload：保留 results 并标记 cached', () => {
  const cached = cachedSearchPayload(JSON.stringify({
    degraded: false,
    results: [{ ...HEALTHY_RESULT }],
  }));
  assert.deepEqual(JSON.parse(cached), { cached: true, results: [{ ...HEALTHY_RESULT }] });
  // 坏缓存不抛异常，按空结果返回。
  assert.deepEqual(JSON.parse(cachedSearchPayload('not json')), { cached: true, results: [] });
  assert.deepEqual(JSON.parse(cachedSearchPayload('{"degraded":true}')), { cached: true, results: [] });
});

test('knowledge_search execute：degraded 结果不写缓存，同 query 重试仍走网关', async () => {
  let calls = 0;
  const harness = await makeHarness(async (query) => {
    calls += 1;
    if (calls === 1) {
      return { query, results: [], latencyMs: 1, degraded: true, error: 'openviking down' };
    }
    return { query, results: [{ ...HEALTHY_HIT }], latencyMs: 1, degraded: false };
  });
  const tool = harness.tools.get('knowledge_search');
  assert.ok(tool);

  const first = JSON.parse(String(await tool.execute({ query: '  Foo   Bar ' }, {})));
  assert.equal(first.degraded, true);
  assert.deepEqual(harness.state.snapshot(), {
    toolCalls: 1,
    searchCalls: 1,
    expandCalls: 0,
    searchCacheHits: 0,
  });

  // 同 query 变体未被缓存：第二次仍真实调用网关并拿到正常结果。
  const second = JSON.parse(String(await tool.execute({ query: '  Foo   Bar ' }, {})));
  assert.equal(second.cached, undefined);
  assert.deepEqual(second.results, [{ ...HEALTHY_RESULT }]);
  assert.equal(harness.calls.length, 2);
  assert.deepEqual(harness.state.snapshot(), {
    toolCalls: 2,
    searchCalls: 2,
    expandCalls: 0,
    searchCacheHits: 0,
  });
});

test('knowledge_search execute：partial、error、degraded 和空结果均不写缓存', async () => {
  const cases: Array<{ name: string; response: FakeSearchResponse }> = [
    {
      name: 'partial',
      response: { query: 'same query', results: [{ ...HEALTHY_HIT }], latencyMs: 1, degraded: false, partial: true },
    },
    {
      name: 'error',
      response: { query: 'same query', results: [{ ...HEALTHY_HIT }], latencyMs: 1, degraded: false, error: 'source failed' },
    },
    {
      name: 'degraded',
      response: { query: 'same query', results: [], latencyMs: 1, degraded: true, error: 'gateway down' },
    },
    {
      name: 'empty',
      response: { query: 'same query', results: [], latencyMs: 1, degraded: false },
    },
  ];

  for (const item of cases) {
    let calls = 0;
    const harness = await makeHarness(async (query) => {
      calls += 1;
      return calls === 1 ? { ...item.response, query } : {
        query,
        results: [{ ...HEALTHY_HIT }],
        latencyMs: 1,
        degraded: false,
      };
    });
    const tool = harness.tools.get('knowledge_search');
    assert.ok(tool);

    const first = JSON.parse(String(await tool.execute({ query: 'same query', topK: 4 }, {})));
    assert.equal(first.cached, undefined, `${item.name} response must be a cache miss`);
    const second = JSON.parse(String(await tool.execute({ query: 'same query', topK: 4 }, {})));
    assert.equal(second.cached, undefined, `${item.name} response must not poison the next call`);
    const third = JSON.parse(String(await tool.execute({ query: 'same query', topK: 4 }, {})));
    assert.equal(third.cached, true, `${item.name} healthy retry should be cached`);
    assert.equal(calls, 2, `${item.name} should call the gateway twice`);
  }
});

test('knowledge_search execute：正常结果缓存命中返回 cached:true 且不消耗预算，topK 封顶 10', async () => {
  const harness = await makeHarness(async (query) => ({
    query,
    results: [{ ...HEALTHY_HIT }],
    latencyMs: 1,
    degraded: false,
  }));
  const tool = harness.tools.get('knowledge_search');
  assert.ok(tool);

  const first = JSON.parse(String(await tool.execute({ query: 'Foo  Bar', topK: 50 }, {})));
  // topK 上限从 50 降到 10：网关实际只收到 10。
  assert.equal(harness.calls[0]?.topK, 10);
  assert.equal(first.cached, undefined);

  // 归一化后的同 query 命中缓存：不调网关、不扣 search/tool 预算、返回 cached:true。
  const second = JSON.parse(String(await tool.execute({ query: '  Foo   Bar ', topK: 10 }, {})));
  assert.deepEqual(second, { cached: true, results: [{ ...HEALTHY_RESULT }] });
  assert.equal(harness.calls.length, 1);

  // 同 query 的不同 topK 不复用缓存，会再次调用网关并扣一次预算。
  const third = JSON.parse(String(await tool.execute({ query: 'Foo Bar', topK: 9 }, {})));
  assert.equal(third.cached, undefined);
  assert.equal(harness.calls[1]?.topK, 9);
  const fourth = JSON.parse(String(await tool.execute({ query: '  Foo   Bar ', topK: 9 }, {})));
  assert.deepEqual(fourth, { cached: true, results: [{ ...HEALTHY_RESULT }] });
  assert.equal(harness.calls.length, 2);
  assert.deepEqual(harness.state.snapshot(), {
    toolCalls: 2,
    searchCalls: 2,
    expandCalls: 0,
    searchCacheHits: 2,
  });

  // 未传 topK 时默认 8（另一个 query 不命中缓存，走真实网关）。
  await tool.execute({ query: 'another query' }, {});
  assert.equal(harness.calls[2]?.topK, 8);
});

test('knowledge_search execute：网关超时返回 TOOL_TIMEOUT JSON，不把异常抛给 agent', async () => {
  const harness = await makeHarness(
    () => new Promise<FakeSearchResponse>(() => undefined),
    { toolTimeoutMs: 20 },
  );
  const tool = harness.tools.get('knowledge_search');
  assert.ok(tool);

  const started = Date.now();
  const parsed = JSON.parse(String(await tool.execute({ query: 'slow query' }, {})));
  assert.equal(parsed.error, 'TOOL_TIMEOUT');
  assert.equal(typeof parsed.instruction, 'string');
  assert.ok(Date.now() - started >= 10);
  assert.deepEqual(harness.state.snapshot(), {
    toolCalls: 1,
    searchCalls: 1,
    expandCalls: 0,
    searchCacheHits: 0,
  });
});
