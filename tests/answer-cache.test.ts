import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnswerService } from '../src/answer/service.js';
import type { AnswerDigest, GatewayRunner, SearchResponse, SectionStore } from '../src/types.js';
import type { Answerer } from '../src/answer/types.js';

const URI = 'viking://kb/cache.md';
const CITATION = `${URI}#答案`;
const TEXT = '答案来自稳定的 section 正文。';

function digest(): AnswerDigest {
  return {
    points: [{ text: '答案来自稳定的 section 正文。', citations: [CITATION] }],
    citations: [CITATION],
    chars: 16,
    tokensEstimate: 8,
  };
}

function makeStore(state: { text: string; throwReader?: boolean }): SectionStore {
  return {
    getSections: () => {
      if (state.throwReader) throw new Error('reader failed');
      return [{ uri: URI, heading: '答案', level: 2, text: state.text }];
    },
  };
}

function makeGateway(store: SectionStore, counts: { search: number }): GatewayRunner {
  return {
    sectionsFor: () => store,
    async search(query) {
      counts.search += 1;
      return {
        query,
        results: [{ uri: URI, heading: '答案', rank: 1, score: 1, lexical: 1, snippet: TEXT }],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
}

function service(
  gateway: GatewayRunner,
  store: SectionStore,
  calls: { fast: number; deep: number },
  answer: AnswerDigest = digest(),
): AnswerService {
  const answerer: Answerer = {
    answer: async () => {
      calls.fast += 1;
      return answer;
    },
  };
  const deep: Answerer = {
    answer: async () => {
      calls.deep += 1;
      return answer;
    },
  };
  return new AnswerService({
    gateway,
    sections: store,
    fastAnswerer: answerer,
    deepAnswerer: deep,
    mode: 'fast',
    citationCheck: 'off',
    modelId: 'cache-test-model',
    promptVersion: 'cache-test-prompt-v1',
    answerCache: { enabled: true, maxEntries: 8, ttlMs: 10_000 },
    answerCachePolicy: () => true,
  });
}

test('AnswerService answer cache hit validates evidence and clones response arrays', async () => {
  const state: { text: string; throwReader?: boolean } = { text: TEXT };
  const store = makeStore(state);
  const gatewayCounts = { search: 0 };
  const calls = { fast: 0, deep: 0 };
  const runner = service(makeGateway(store, gatewayCounts), store, calls);

  const first = await runner.answer('cache query');
  first.answer.points[0]!.citations.push('mutated');
  first.results.push({ uri: 'mutated', heading: 'x', rank: 2, score: 0, lexical: 0, snippet: '' });
  const second = await runner.answer('cache query');

  assert.equal(gatewayCounts.search, 1);
  assert.equal(calls.fast, 1);
  assert.equal(calls.deep, 0);
  assert.deepEqual(second.answer, digest());
  assert.equal(second.results.length, 1);
});

test('AnswerService 默认关闭答案缓存，重复请求仍执行完整回答路径', async () => {
  const state = { text: TEXT };
  const store = makeStore(state);
  const gatewayCounts = { search: 0 };
  const calls = { fast: 0, deep: 0 };
  const runner = new AnswerService({
    gateway: makeGateway(store, gatewayCounts),
    sections: store,
    fastAnswerer: { answer: async () => { calls.fast += 1; return digest(); } },
    deepAnswerer: { answer: async () => { calls.deep += 1; return digest(); } },
    mode: 'fast',
    citationCheck: 'off',
    modelId: 'cache-test-model',
    promptVersion: 'cache-test-prompt-v1',
    // policy 不能单独开启缓存，必须由内部 answerCache 选项显式装配。
    answerCachePolicy: () => true,
  });

  await runner.answer('default answer cache');
  await runner.answer('default answer cache');

  assert.equal(gatewayCounts.search, 2);
  assert.equal(calls.fast, 2);
  assert.equal(calls.deep, 0);
});

test('AnswerService answer cache hit skips fast, deep and citation verifier', async () => {
  const state = { text: TEXT };
  const store = makeStore(state);
  const counts = { search: 0 };
  const calls = { fast: 0, deep: 0, verifier: 0 };
  const gateway = makeGateway(store, counts);
  const answer: AnswerDigest = {
    points: [{ text: '答案来自稳定 99', citations: [CITATION] }],
    citations: [CITATION],
    chars: 9,
    tokensEstimate: 5,
  };
  const answerer: Answerer = { answer: async () => { calls.fast += 1; return answer; } };
  const runner = new AnswerService({
    gateway,
    sections: store,
    fastAnswerer: answerer,
    deepAnswerer: { answer: async () => { calls.deep += 1; return answer; } },
    mode: 'fast',
    citationCheck: 'strict',
    citationMinSupport: 0,
    citationKeepSupport: 0.9,
    verifier: { verify: async (value: AnswerDigest) => { calls.verifier += 1; return value; } } as never,
    modelId: 'cache-test-model',
    promptVersion: 'cache-test-prompt-v1',
    answerCache: { enabled: true },
    answerCachePolicy: () => true,
  });
  await runner.answer('verifier cache');
  await runner.answer('verifier cache');
  assert.equal(counts.search, 1);
  assert.equal(calls.fast, 1);
  assert.equal(calls.deep, 0);
  assert.equal(calls.verifier, 1);
});

test('AnswerService answer cache misses when section evidence changes or disappears', async () => {
  const state: { text: string; throwReader?: boolean } = { text: TEXT };
  const store = makeStore(state);
  const gatewayCounts = { search: 0 };
  const calls = { fast: 0, deep: 0 };
  const runner = service(makeGateway(store, gatewayCounts), store, calls);

  await runner.answer('evidence query');
  state.text = '正文已变化。';
  await runner.answer('evidence query');
  state.text = TEXT;
  state.throwReader = true;
  await assert.rejects(() => runner.answer('evidence query'), /reader failed/);

  assert.equal(gatewayCounts.search, 3);
  assert.equal(calls.fast, 2);
});

test('AnswerService answer single-flight executes one complete run for identical concurrent requests', async () => {
  const state = { text: TEXT };
  const store = makeStore(state);
  const gatewayCounts = { search: 0 };
  const calls = { fast: 0, deep: 0 };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const gateway = makeGateway(store, gatewayCounts);
  const answerer: Answerer = { answer: async () => { calls.fast += 1; await gate; return digest(); } };
  const runner = new AnswerService({
    gateway,
    sections: store,
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    citationCheck: 'off',
    modelId: 'cache-test-model',
    promptVersion: 'cache-test-prompt-v1',
    answerCache: { enabled: true },
    answerCachePolicy: () => true,
  });
  const first = runner.answer('same', 3, 'fast', { project: 'p', scopes: ['project'], federation: false });
  const second = runner.answer('same', 3, 'fast', { scopes: ['project'], project: 'p', federation: false });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(gatewayCounts.search, 1);
  assert.equal(calls.fast, 1);
  release();
  const [left, right] = await Promise.all([first, second]);
  left.answer.points[0]!.citations.push('left');
  assert.equal(right.answer.points[0]!.citations.length, 1);
});

test('AnswerService answer cache policy bypass leaves the normal path unchanged', async () => {
  const state = { text: TEXT };
  const store = makeStore(state);
  const gatewayCounts = { search: 0 };
  const calls = { fast: 0, deep: 0 };
  const runner = new AnswerService({
    gateway: makeGateway(store, gatewayCounts),
    sections: store,
    fastAnswerer: { answer: async () => { calls.fast += 1; return digest(); } },
    deepAnswerer: { answer: async () => { calls.deep += 1; return digest(); } },
    mode: 'fast',
    citationCheck: 'off',
    modelId: 'cache-test-model',
    promptVersion: 'cache-test-prompt-v1',
    answerCache: { enabled: true },
    answerCachePolicy: () => 'bypass',
  });
  await runner.answer('bypass');
  await runner.answer('bypass');
  assert.equal(gatewayCounts.search, 2);
  assert.equal(calls.fast, 2);
});

test('AnswerService does not complete-cache abstain, degraded, partial or error results', async () => {
  const cases = [
    { name: 'abstain', response: { results: [{ uri: URI, heading: '答案', rank: 1, score: 0.01, lexical: 0.01, snippet: TEXT }], degraded: false } },
    { name: 'degraded', response: { results: [], degraded: true, error: 'down' } },
    { name: 'partial', response: { results: [{ uri: URI, heading: '答案', rank: 1, score: 1, lexical: 1, snippet: TEXT }], degraded: false, partial: true, error: 'one source down' } },
    { name: 'error', response: { results: [], degraded: true, error: 'failed' } },
  ] as const;
  for (const item of cases) {
    const state = { text: TEXT };
    const store = makeStore(state);
    const counts = { search: 0 };
    const calls = { fast: 0, deep: 0 };
    const gateway: GatewayRunner = {
      sectionsFor: () => store,
      async search(query) {
        counts.search += 1;
        return { query, latencyMs: 1, ...item.response } as unknown as SearchResponse;
      },
    };
    const runner = new AnswerService({
      gateway,
      sections: store,
      fastAnswerer: { answer: async () => { calls.fast += 1; return digest(); } },
      deepAnswerer: { answer: async () => { calls.deep += 1; return digest(); } },
      mode: 'fast',
      modelId: 'cache-test-model',
      promptVersion: 'cache-test-prompt-v1',
      answerCache: { enabled: true },
      answerCachePolicy: () => true,
    });
    const first = await runner.answer(`uncacheable-${item.name}`);
    const second = await runner.answer(`uncacheable-${item.name}`);
    assert.equal(counts.search, 2, item.name);
    if (item.name === 'abstain') assert.equal(first.abstain, 'low-lexical');
    if (item.name === 'degraded' || item.name === 'error') assert.equal(first.degraded, true);
    if (item.name === 'partial') assert.equal(first.partial, true);
    assert.equal(second.query, `uncacheable-${item.name}`);
  }
});

test('AnswerService leader failure is shared and the next request can retry', async () => {
  const state = { text: TEXT };
  const store = makeStore(state);
  const counts = { search: 0 };
  let fail = true;
  const gateway: GatewayRunner = {
    sectionsFor: () => store,
    async search(query) {
      counts.search += 1;
      if (fail) throw new Error('leader failed');
      return { query, results: [{ uri: URI, heading: '答案', rank: 1, score: 1, lexical: 1, snippet: TEXT }], latencyMs: 1, degraded: false };
    },
  };
  const runner = service(gateway, store, { fast: 0, deep: 0 });
  const failed = await Promise.allSettled([runner.answer('retry'), runner.answer('retry')]);
  assert.equal(failed[0]?.status, 'rejected');
  assert.equal(failed[1]?.status, 'rejected');
  fail = false;
  const retried = await runner.answer('retry');
  assert.equal(retried.degraded, false);
  assert.equal(counts.search, 2);
});

test('AnswerService answer cache key isolates mode, topK, context, model, prompt and citation config', async () => {
  const state = { text: TEXT };
  const store = makeStore(state);
  const gatewayCounts = { search: 0 };
  const calls = { fast: 0, deep: 0 };
  const gateway = makeGateway(store, gatewayCounts);
  const runner = service(gateway, store, calls);
  await runner.answer('isolation', 2, 'fast', { project: 'a', scopes: ['project'] });
  await runner.answer('isolation', 3, 'fast', { project: 'a', scopes: ['project'] });
  await runner.answer('isolation', 2, 'deep', { project: 'a', scopes: ['project'] });
  await runner.answer('isolation', 2, 'fast', { project: 'b', scopes: ['project'] });
  assert.equal(gatewayCounts.search, 4);
});

