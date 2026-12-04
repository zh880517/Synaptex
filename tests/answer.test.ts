import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { LlmAnswerer } from '../src/answer/llm-answerer.js';
import { CitationVerifier } from '../src/answer/citation-verifier.js';
import { AnswerService } from '../src/answer/service.js';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/http.js';
import type { AnswerDigest, GatewayRunner, SectionStore } from '../src/types.js';

const SECTIONS = [
  { uri: 'viking://kb/A.md', heading: '施法主链路', text: 'UI 输入后进入逻辑校验，然后 Cast 并通知表现层。' },
];

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

test('LlmAnswerer：解析 points/citations，answerable=false 返回空', async () => {
  const answerer = new LlmAnswerer({
    baseUrl: 'http://llm.local/v1',
    model: 'm',
    apiKey: 'k',
    fetchImpl: (async () => jsonResponse({
      choices: [{ message: { content: JSON.stringify({
        answerable: true,
        points: [{ text: 'UI→逻辑校验→Cast→表现', citations: ['S1'] }],
      }) } }],
    })) as typeof fetch,
  });
  const answer = await answerer.answer('施法链路', SECTIONS);
  assert.equal(answer.points.length, 1);
  assert.equal(answer.points[0]?.text, 'UI→逻辑校验→Cast→表现');
  assert.deepEqual(answer.citations, ['viking://kb/A.md#施法主链路']);

  const notAnswerable = new LlmAnswerer({
    baseUrl: 'http://llm.local/v1',
    model: 'm',
    apiKey: 'k',
    fetchImpl: (async () => jsonResponse({ choices: [{ message: { content: '{"answerable":false,"points":[]}' } }] })) as typeof fetch,
  });
  assert.deepEqual(await notAnswerable.answer('缺失内容', SECTIONS), {
    points: [], citations: [], chars: 0, tokensEstimate: 0,
  });
});

test('AnswerService：gateway 结果 → section 正文 → answer', async () => {
  const digest: AnswerDigest = {
    points: [{ text: 'UI 输入 → 逻辑校验 → Cast', citations: ['viking://kb/A.md#施法主链路'] }],
    citations: ['viking://kb/A.md#施法主链路'],
    chars: 18,
    tokensEstimate: 9,
  };
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [{ uri: 'viking://kb/A.md', heading: '施法主链路', rank: 1, score: 1, lexical: 1, snippet: '...' }],
        latencyMs: 4,
        degraded: false,
      };
    },
  };
  const store: SectionStore = {
    getSections: () => [{ uri: 'viking://kb/A.md', heading: '施法主链路', level: 2, text: '完整正文' }],
  };
  const answerer = { answer: async () => digest } as unknown as LlmAnswerer;
  const service = new AnswerService({
    gateway,
    sections: store,
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, digest);
  assert.equal(result.results.length, 1);
  assert.equal(result.degraded, false);
});

test('AnswerService：auto 复杂问题走 deep，deep 失败降级 fast', async () => {
  const digest: AnswerDigest = {
    points: [{ text: '答案', citations: ['viking://kb/A.md#施法主链路'] }],
    citations: ['viking://kb/A.md#施法主链路'],
    chars: 2,
    tokensEstimate: 1,
  };
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [{ uri: 'viking://kb/A.md', heading: '施法主链路', rank: 1, score: 0.8, lexical: 0.8, snippet: '...' }],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
  const store: SectionStore = {
    getSections: () => [{ uri: 'viking://kb/A.md', heading: '施法主链路', level: 2, text: '施法链路完整正文' }],
  };
  let fastCalls = 0;
  let deepCalls = 0;
  const fast = { answer: async () => { fastCalls += 1; return digest; } } as unknown as LlmAnswerer;
  const deep = {
    answer: async () => {
      deepCalls += 1;
      throw new Error('timeout');
    },
  } as unknown as LlmAnswerer;
  const service = new AnswerService({
    gateway,
    sections: store,
    fastAnswerer: fast,
    deepAnswerer: deep,
    mode: 'auto',
  });
  const result = await service.answer('为什么施法链路会失败？');
  assert.equal(result.mode, 'fast');
  assert.equal(deepCalls, 1);
  assert.equal(fastCalls, 1);
  assert.equal(result.degraded, false);
  assert.deepEqual(result.answer, digest);
});

test('AnswerService：citation 指向不存在 section 时丢弃并抽取式降级', async () => {
  const bad: AnswerDigest = {
    points: [{ text: '错误引用', citations: ['viking://kb/A.md#不存在的标题'] }],
    citations: ['viking://kb/A.md#不存在的标题'],
    chars: 4,
    tokensEstimate: 2,
  };
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [{ uri: 'viking://kb/A.md', heading: '施法主链路', rank: 1, score: 0.9, lexical: 0.9, snippet: '...' }],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
  const store: SectionStore = {
    getSections: () => [{ uri: 'viking://kb/A.md', heading: '施法主链路', level: 2, text: '施法链路从 UI 开始，经过逻辑校验。' }],
  };
  const fast = { answer: async () => bad } as unknown as LlmAnswerer;
  const service = new AnswerService({
    gateway,
    sections: store,
    fastAnswerer: fast,
    deepAnswerer: fast,
    mode: 'fast',
  });
  const result = await service.answer('施法链路');
  assert.equal(result.degraded, true);
  assert.ok(result.answer.points.length > 0);
  assert.ok(result.answer.points.every((point) => point.citations.every((citation) => !citation.includes('不存在的标题'))));
});

test('CitationVerifier：只保留 section 原文支持的答案点', async () => {
  const verifier = new CitationVerifier({
    baseUrl: 'http://llm.local/v1',
    model: 'm',
    apiKey: 'k',
    fetchImpl: (async () => jsonResponse({ choices: [{ message: { content: '{"supported":[1]}' } }] })) as typeof fetch,
  });
  const store: SectionStore = {
    getSections: () => [
      { uri: 'viking://kb/A.md', heading: '施法主链路', level: 2, text: '施法从 UI 输入开始。' },
      { uri: 'viking://kb/A.md', heading: '对象池', level: 2, text: '禁止直接销毁。' },
    ],
  };
  const answer = await verifier.verify({
    points: [
      { text: '施法从 UI 输入开始', citations: ['viking://kb/A.md#施法主链路'] },
      { text: '对象池禁止直接销毁', citations: ['viking://kb/A.md#对象池'] },
    ],
    citations: ['viking://kb/A.md#施法主链路', 'viking://kb/A.md#对象池'],
    chars: 20,
    tokensEstimate: 10,
  }, store);
  assert.equal(answer.points.length, 1);
  assert.equal(answer.points[0]?.text, '施法从 UI 输入开始');
});

test('POST /api/answer：未配置返回 503，配置后返回 answer', async () => {
  const gateway: GatewayRunner = {
    async search(query) {
      return { query, results: [], latencyMs: 1, degraded: false };
    },
  };
  const noAnswer = createHttpServer({ gateway, config: defaultConfig() });
  await new Promise<void>((resolve) => noAnswer.listen(0, '127.0.0.1', () => resolve()));
  try {
    const port = (noAnswer.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '施法链路' }),
    });
    assert.equal(response.status, 503);
  } finally {
    await new Promise<void>((resolve) => noAnswer.close(() => resolve()));
  }

  const digest: AnswerDigest = { points: [], citations: [], chars: 0, tokensEstimate: 0 };
  const withAnswer = createHttpServer({
    gateway,
    config: defaultConfig(),
    answer: { answer: async (query: string) => ({ query, answer: digest, results: [], latencyMs: 1, degraded: false }) },
  });
  await new Promise<void>((resolve) => withAnswer.listen(0, '127.0.0.1', () => resolve()));
  try {
    const port = (withAnswer.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '施法链路' }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { answer: AnswerDigest };
    assert.deepEqual(body.answer, digest);
  } finally {
    await new Promise<void>((resolve) => withAnswer.close(() => resolve()));
  }
});
