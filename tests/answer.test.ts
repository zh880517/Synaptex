import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { LlmAnswerer } from '../src/answer/llm-answerer.js';
import { DshAnswerer } from '../src/answer/dsh-answerer.js';
import { ToolState } from '../src/answer/tool-state.js';
import { CitationVerifier } from '../src/answer/citation-verifier.js';
import { AnswerService } from '../src/answer/service.js';
import { defaultConfig, initConfig, loadConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type {
  AnswerDigest,
  GatewayRunner,
  KbSection,
  SearchContext,
  SectionStore,
} from '../src/types.js';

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

test('LlmAnswerer：响应体读取挂起时仍受 timeoutMs 约束', async () => {
  const answerer = new LlmAnswerer({
    baseUrl: 'http://llm.local/v1',
    model: 'm',
    apiKey: 'k',
    timeoutMs: 20,
    fetchImpl: (async (_url, init) => ({
      ok: true,
      status: 200,
      text: () => new Promise<string>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      }),
    }) as Response) as typeof fetch,
  });
  let guard: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      assert.rejects(() => answerer.answer('q', SECTIONS), /LLM answer timeout/),
      new Promise((_, reject) => {
        guard = setTimeout(() => reject(new Error('response body timeout test exceeded')), 200);
        guard.unref();
      }),
    ]);
  } finally {
    if (guard !== undefined) clearTimeout(guard);
  }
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
    // 本用例只关心 gateway→section→answer 装配，关闭 citation 过滤。
    citationCheck: 'off',
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, digest);
  assert.equal(result.results.length, 1);
  assert.equal(result.degraded, false);
});

test('AnswerService：关闭 DSH 时直接返回知识库命中且不调用回答器', async () => {
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [{ uri: 'viking://kb/A.md', heading: '施法主链路', rank: 1, score: 0.9, lexical: 0.9, snippet: '命中片段' }],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
  const store: SectionStore = {
    getSections: () => [{ uri: 'viking://kb/A.md', heading: '施法主链路', level: 2, text: '施法链路从 UI 开始，经过逻辑校验。' }],
  };
  let calls = 0;
  const answerer = { answer: async () => { calls += 1; throw new Error('DSH 不应被调用'); } } as unknown as LlmAnswerer;
  const service = new AnswerService({
    gateway, sections: store, fastAnswerer: answerer, deepAnswerer: answerer,
    useDsh: false, citationCheck: 'off',
  });
  const result = await service.answer('施法链路');
  assert.equal(calls, 0);
  assert.equal(result.mode, 'fast');
  assert.equal(result.degraded, false);
  assert.equal(result.answer.points[0]?.text, '施法链路从 UI 开始，经过逻辑校验。');
  assert.deepEqual(result.answer.citations, ['viking://kb/A.md#施法主链路']);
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
    citationCheck: 'off',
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

// ---- M1.1 Task A：citation 启发式校验 / strict 三档分流 ----

const KB_URI = 'viking://kb/A.md';
const MAIN_CITATION = `${KB_URI}#施法主链路`;
const POOL_CITATION = `${KB_URI}#对象池`;
const MAIN_TEXT = '施法从 UI 输入开始，经过逻辑校验后 Cast，并通知表现层。';
const POOL_TEXT = '对象池复用与销毁规则：禁止直接销毁，复用前必须重置。';

function kbSections(overrides: Partial<Record<'main' | 'pool', string>> = {}): KbSection[] {
  return [
    { uri: KB_URI, heading: '施法主链路', level: 2, text: overrides.main ?? MAIN_TEXT },
    { uri: KB_URI, heading: '对象池', level: 2, text: overrides.pool ?? POOL_TEXT },
  ];
}

function kbStore(overrides: Partial<Record<'main' | 'pool', string>> = {}): SectionStore {
  const sections = kbSections(overrides);
  return { getSections: (uri) => (uri === KB_URI ? sections : null) };
}

function kbGateway(score = 1): GatewayRunner {
  return {
    async search(query) {
      return {
        query,
        results: [
          { uri: KB_URI, heading: '施法主链路', rank: 1, score, lexical: score, snippet: '...' },
          { uri: KB_URI, heading: '对象池', rank: 2, score: score - 0.1, lexical: score - 0.1, snippet: '...' },
        ],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
}

function makeDigest(points: AnswerDigest['points']): AnswerDigest {
  const citations = [...new Set(points.flatMap((point) => point.citations))];
  const chars = points.reduce((sum, point) => sum + point.text.length, 0);
  return { points, citations, chars, tokensEstimate: Math.ceil(chars / 2) };
}

function fakeAnswerer(answer: AnswerDigest): LlmAnswerer {
  return { answer: async () => answer } as unknown as LlmAnswerer;
}

test('AnswerService：默认 heuristic 丢弃 citation 不支持的答案点', async () => {
  const supported = { text: '施法从 UI 输入开始', citations: [MAIN_CITATION] };
  const unsupported = { text: '服务器部署使用 Kubernetes 集群', citations: [MAIN_CITATION] };
  const digest = makeDigest([supported, unsupported]);
  const logs: string[] = [];
  const answerer = fakeAnswerer(digest);
  const service = new AnswerService({
    gateway: kbGateway(),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer.points, [supported]);
  assert.equal(result.degraded, false);
  assert.ok(logs.some((line) => line === 'citation check mode=heuristic checked=2 dropped=1'));
});

test('AnswerService：citationCheck=off 原样保留答案点', async () => {
  const digest = makeDigest([
    { text: '施法从 UI 输入开始', citations: [MAIN_CITATION] },
    { text: '服务器部署使用 Kubernetes 集群', citations: [MAIN_CITATION] },
  ]);
  const answerer = fakeAnswerer(digest);
  const service = new AnswerService({
    gateway: kbGateway(),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    citationCheck: 'off',
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, digest);
});

test('AnswerService：strict 三档——高分直接留、中间区间才调 verifier、低分丢弃', async () => {
  const high = { text: '施法从 UI 输入开始', citations: [MAIN_CITATION] };
  const middle = { text: '对象池复用与弹道飞行', citations: [POOL_CITATION] };
  const low = { text: '服务器部署使用 Kubernetes 集群', citations: [MAIN_CITATION] };
  const digest = makeDigest([high, middle, low]);
  const verified: AnswerDigest[] = [];
  const verifier = {
    async verify(answer: AnswerDigest) {
      verified.push(answer);
      return answer;
    },
  } as unknown as CitationVerifier;
  const logs: string[] = [];
  const answerer = fakeAnswerer(digest);
  const service = new AnswerService({
    gateway: kbGateway(),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    verifier,
    citationCheck: 'strict',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer.points, [high, middle]);
  assert.equal(verified.length, 1);
  assert.deepEqual(verified[0]?.points, [middle]);
  assert.ok(logs.some((line) => line.includes('mode=strict') && line.includes('checked=3') && line.includes('verified=1')));
});

test('AnswerService：strict 合并按 text+citations 键映射，verifier 返回克隆点也不丢', async () => {
  const high = { text: '施法从 UI 输入开始', citations: [MAIN_CITATION] };
  const middle = { text: '对象池复用与弹道飞行', citations: [POOL_CITATION] };
  const digest = makeDigest([high, middle]);
  let received: AnswerDigest | undefined;
  const verifier = {
    async verify(answer: AnswerDigest) {
      received = answer;
      // 模拟 verifier 实现返回 JSON 深拷贝（引用全部变化）。
      return JSON.parse(JSON.stringify(answer)) as AnswerDigest;
    },
  } as unknown as CitationVerifier;
  const answerer = fakeAnswerer(digest);
  const service = new AnswerService({
    gateway: kbGateway(),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    verifier,
    citationCheck: 'strict',
    log: () => {},
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(received?.points, [middle]);
  // 命中后保留原始点对象（而不是克隆对象），high+middle 都在原序。
  assert.deepEqual(result.answer.points, [high, middle]);
  assert.equal(result.answer.points[0], high);
  assert.equal(result.answer.points[1], middle);
});

test('AnswerService：strict verifier 拒绝 middle 时 high 保留、被拒点丢弃、顺序不变', async () => {
  const highA = { text: '施法从 UI 输入开始', citations: [MAIN_CITATION] };
  const middle = { text: '对象池复用与弹道飞行', citations: [POOL_CITATION] };
  const highB = { text: '对象池复用与销毁规则', citations: [POOL_CITATION] };
  const digest = makeDigest([highA, middle, highB]);
  const verifier = {
    async verify(): Promise<AnswerDigest> {
      return makeDigest([]);
    },
  } as unknown as CitationVerifier;
  const logs: string[] = [];
  const answerer = fakeAnswerer(digest);
  const service = new AnswerService({
    gateway: kbGateway(),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    verifier,
    citationCheck: 'strict',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer.points, [highA, highB]);
  assert.ok(logs.some((line) => line.includes('mode=strict') && line.includes('dropped=1') && line.includes('verified=1')));
});

test('AnswerService：citationKeepSupport 钳制到 [0,1]，>1 不会把高分点挤进 verifier', async () => {
  const high = { text: '施法从 UI 输入开始', citations: [MAIN_CITATION] };
  const digest = makeDigest([high]);
  let calls = 0;
  const verifier = {
    async verify(answer: AnswerDigest) {
      calls += 1;
      return answer;
    },
  } as unknown as CitationVerifier;
  const logs: string[] = [];
  const answerer = fakeAnswerer(digest);
  const service = new AnswerService({
    gateway: kbGateway(),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    verifier,
    citationCheck: 'strict',
    citationKeepSupport: 1.5,
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer.points, [high]);
  assert.equal(calls, 0);
  assert.ok(logs.some((line) => line.includes('keptHigh=1')));
});

test('AnswerService：strict verifier 失败时回退启发式结果，不误删', async () => {
  const supported = { text: '施法从 UI 输入开始', citations: [MAIN_CITATION] };
  const middle = { text: '对象池复用与弹道飞行', citations: [POOL_CITATION] };
  const unsupported = { text: '服务器部署使用 Kubernetes 集群', citations: [MAIN_CITATION] };
  const digest = makeDigest([supported, middle, unsupported]);
  const verifier = {
    async verify(): Promise<AnswerDigest> {
      throw new Error('verifier down');
    },
  } as unknown as CitationVerifier;
  const logs: string[] = [];
  const answerer = fakeAnswerer(digest);
  const service = new AnswerService({
    gateway: kbGateway(),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    verifier,
    citationCheck: 'strict',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  // 回退启发式：high + middle 都保留，unsupported 仍丢弃，顺序不变。
  assert.deepEqual(result.answer.points, [supported, middle]);
  assert.ok(logs.some((line) => line.includes('reason=verify-failed')));
});

test('AnswerService：strict 未注入 verifier 时降级 heuristic 并记录日志', async () => {
  const supported = { text: '施法从 UI 输入开始', citations: [MAIN_CITATION] };
  const middle = { text: '对象池复用与弹道飞行', citations: [POOL_CITATION] };
  const unsupported = { text: '服务器部署使用 Kubernetes 集群', citations: [MAIN_CITATION] };
  const digest = makeDigest([supported, middle, unsupported]);
  const logs: string[] = [];
  const answerer = fakeAnswerer(digest);
  const service = new AnswerService({
    gateway: kbGateway(),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    citationCheck: 'strict',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer.points, [supported, middle]);
  assert.ok(logs.some((line) => line.includes('fallback=heuristic') && line.includes('reason=no-verifier')));
});

test('AnswerService：全部点被过滤后走抽取式降级', async () => {
  const unsupported = { text: '服务器部署使用 Kubernetes 集群', citations: [MAIN_CITATION] };
  const digest = makeDigest([unsupported]);
  const logs: string[] = [];
  const answerer = fakeAnswerer(digest);
  const service = new AnswerService({
    gateway: kbGateway(0.9),
    sections: kbStore({ main: '施法链路从 UI 输入开始，经过逻辑校验，然后 Cast 并通知表现层。' }),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    citationCheck: 'strict',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.equal(result.degraded, true);
  assert.ok(result.answer.points.length > 0);
  assert.ok(result.answer.points.every((point) => point.citations.every((citation) => citation.startsWith(KB_URI))));
  assert.ok(logs.some((line) => line.includes('mode=strict') && line.includes('dropped=1')));
});

test('AnswerService：fast 全部点被过滤后继续走 deep', async () => {
  const unsupported = { text: '服务器部署使用 Kubernetes 集群', citations: [MAIN_CITATION] };
  const supported = { text: '施法从 UI 输入开始', citations: [MAIN_CITATION] };
  const fast = fakeAnswerer(makeDigest([unsupported]));
  const deep = fakeAnswerer(makeDigest([supported]));
  const service = new AnswerService({
    gateway: kbGateway(0.8),
    sections: kbStore(),
    fastAnswerer: fast,
    deepAnswerer: deep,
    mode: 'auto',
    log: () => {},
  });
  const result = await service.answer('施法链路');
  assert.equal(result.mode, 'deep');
  assert.deepEqual(result.answer.points, [supported]);
});

test('config：citationCheck 默认与 verifyCitations 兼容映射', () => {
  assert.equal(defaultConfig().answer?.citationCheck, 'heuristic');
  assert.equal(defaultConfig().answer?.citationMinSupport, 0.45);
  assert.equal(defaultConfig().answer?.citationKeepSupport, 0.8);

  const dir = makeTempDir('synaptex-config-');
  try {
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ answer: { verifyCitations: true } }), 'utf8');
    const strict = loadConfig(file);
    assert.equal(strict.answer?.citationCheck, 'strict');
    assert.equal(strict.answer?.citationMinSupport, 0.45);
    assert.equal(strict.answer?.citationKeepSupport, 0.8);

    writeFileSync(file, JSON.stringify({ answer: { verifyCitations: false } }), 'utf8');
    assert.equal(loadConfig(file).answer?.citationCheck, 'heuristic');

    writeFileSync(file, JSON.stringify({ answer: { verifyCitations: true, citationCheck: 'off' } }), 'utf8');
    assert.equal(loadConfig(file).answer?.citationCheck, 'off');

    writeFileSync(file, JSON.stringify({ answer: { citationCheck: 'strict' } }), 'utf8');
    const explicit = loadConfig(file);
    assert.equal(explicit.answer?.citationCheck, 'strict');
    assert.equal(explicit.answer?.verifyCitations, false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('config：init 落盘省略 citationCheck，之后改 verifyCitations 可映射 strict', () => {
  const dir = makeTempDir('synaptex-init-');
  // initConfig → saveConfig → ensureDataDir 会按 dataDir() 创建数据目录；测试内把
  // SYNAPTEX_HOME 指向临时目录，避免在干净机器上创建真实的 %APPDATA%\Synaptex / ~/.synaptex。
  const originalSynaptexHome = process.env.SYNAPTEX_HOME;
  process.env.SYNAPTEX_HOME = dir;
  try {
    const file = join(dir, 'config.json');
    const result = initConfig(file);
    assert.equal(result.created, true);
    // 已存在时 initConfig 不覆盖、返回 created=false（行为不变）。
    assert.equal(initConfig(file).created, false);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { answer?: Record<string, unknown> };
    assert.ok(raw.answer);
    assert.equal(Object.prototype.hasOwnProperty.call(raw.answer, 'citationCheck'), false);
    // 未改 legacy 开关时仍走默认 heuristic。
    assert.equal(loadConfig(file).answer?.citationCheck, 'heuristic');

    // 用户只改 verifyCitations=true（旧兼容路径）→ 必须映射为 strict。
    writeFileSync(file, JSON.stringify({ ...raw, answer: { ...raw.answer, verifyCitations: true } }), 'utf8');
    assert.equal(loadConfig(file).answer?.citationCheck, 'strict');
  } finally {
    if (originalSynaptexHome === undefined) delete process.env.SYNAPTEX_HOME;
    else process.env.SYNAPTEX_HOME = originalSynaptexHome;
    cleanupTempDir(dir);
  }
});

// ---- M1.1 Task D：通用 answerability 门禁 ----

const EMPTY_DIGEST: AnswerDigest = { points: [], citations: [], chars: 0, tokensEstimate: 0 };

test('AnswerService：默认 heuristic 在 top1 低分时弃权（空答案 + abstain，不算 degraded）', async () => {
  let calls = 0;
  const answerer = {
    answer: async () => {
      calls += 1;
      return makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
    },
  } as unknown as LlmAnswerer;
  const logs: string[] = [];
  const service = new AnswerService({
    gateway: kbGateway(0.3),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, EMPTY_DIGEST);
  assert.equal(result.abstain, 'low-score');
  assert.equal(result.degraded, false);
  assert.equal(result.mode, 'fast');
  assert.equal(result.results.length, 2);
  assert.equal(result.latencyMs, 1);
  assert.equal(calls, 0);
  assert.ok(logs.some((line) => line === 'abstained reason=low-score bestLexical=0.3 bestScore=0.3'));
});

test('AnswerService：top1 lexical 过低时按 low-lexical 弃权且不调 answerer', async () => {
  let calls = 0;
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [
          { uri: KB_URI, heading: '施法主链路', rank: 1, score: 0.9, lexical: 0.02, snippet: '...' },
          { uri: KB_URI, heading: '对象池', rank: 2, score: 0.95, lexical: 0.8, snippet: '...' },
        ],
        latencyMs: 7,
        degraded: false,
      };
    },
  };
  const answerer = {
    answer: async () => {
      calls += 1;
      return makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
    },
  } as unknown as LlmAnswerer;
  const logs: string[] = [];
  const service = new AnswerService({
    gateway,
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'auto',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, EMPTY_DIGEST);
  assert.equal(result.abstain, 'low-lexical');
  assert.equal(result.degraded, false);
  assert.equal(result.mode, 'fast');
  assert.equal(result.latencyMs, 7);
  assert.equal(calls, 0);
  assert.ok(logs.some((line) => line.includes('abstained reason=low-lexical')));
});

test('AnswerService：answerability=off 时完全跳过门禁，低分结果照常生成答案', async () => {
  let calls = 0;
  const digest = makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
  const answerer = {
    answer: async () => {
      calls += 1;
      return digest;
    },
  } as unknown as LlmAnswerer;
  const logs: string[] = [];
  const service = new AnswerService({
    gateway: kbGateway(0.1),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    citationCheck: 'off',
    answerability: 'off',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, digest);
  assert.equal(result.abstain, undefined);
  assert.equal(result.degraded, false);
  assert.equal(calls, 1);
  assert.ok(!logs.some((line) => line.includes('abstained')));
});

test('AnswerService：健康 top1 继续走 answerer，不受门禁影响', async () => {
  let calls = 0;
  const digest = makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
  const answerer = {
    answer: async () => {
      calls += 1;
      return digest;
    },
  } as unknown as LlmAnswerer;
  const service = new AnswerService({
    gateway: kbGateway(1),
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    citationCheck: 'off',
    log: () => {},
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, digest);
  assert.equal(result.abstain, undefined);
  assert.equal(result.degraded, false);
  assert.equal(calls, 1);
});

test('AnswerService：空结果按 no-results 弃权（degraded=false），不调 answerer', async () => {
  let calls = 0;
  const gateway: GatewayRunner = {
    async search(query) {
      return { query, results: [], latencyMs: 2, degraded: false };
    },
  };
  const answerer = {
    answer: async () => {
      calls += 1;
      return makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
    },
  } as unknown as LlmAnswerer;
  const logs: string[] = [];
  const service = new AnswerService({
    gateway,
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, EMPTY_DIGEST);
  assert.equal(result.abstain, 'no-results');
  assert.equal(result.degraded, false);
  assert.equal(result.mode, 'fast');
  assert.equal(result.latencyMs, 2);
  assert.equal(calls, 0);
  assert.ok(logs.some((line) => line.includes('abstained reason=no-results')));
});

test('AnswerService：gateway degraded 保持故障语义，不写成弃权', async () => {
  let calls = 0;
  const gateway: GatewayRunner = {
    async search(query) {
      return { query, results: [], latencyMs: 3, degraded: true, error: 'openviking down' };
    },
  };
  const answerer = {
    answer: async () => {
      calls += 1;
      return makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
    },
  } as unknown as LlmAnswerer;
  const service = new AnswerService({
    gateway,
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    log: () => {},
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, EMPTY_DIGEST);
  assert.equal(result.degraded, true);
  assert.equal(result.abstain, undefined);
  assert.equal(result.error, 'openviking down');
  assert.equal(calls, 0);
});

// ---- M1.2-C 审查 SF-2：partial + error 时把故障信息透传进 AnswerResult ----

test('AnswerService：partial+error 且空结果（answerability=off）仍带出 error，degraded=false', async () => {
  let calls = 0;
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [],
        latencyMs: 5,
        degraded: false,
        partial: true,
        error: 'source b down',
        sources: ['a', 'b'],
      };
    },
  };
  const answerer = {
    answer: async () => {
      calls += 1;
      return makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
    },
  } as unknown as LlmAnswerer;
  const service = new AnswerService({
    gateway,
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    answerability: 'off',
    log: () => {},
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, EMPTY_DIGEST);
  assert.equal(result.results.length, 0);
  assert.equal(result.error, 'source b down', 'partial+error 时必须透传 gateway error');
  assert.equal(result.degraded, false, 'partial 不等于 degraded');
  // Q2：AnswerResult 携带 partial/sources 供 MCP 回退复用（HTTP /api/answer 白名单不输出）。
  assert.equal(result.partial, true);
  assert.deepEqual(result.sources, ['a', 'b']);
  assert.equal(calls, 0);
});

test('AnswerService：partial+error 且 answerability 弃权时 error 与 abstain 同时保留', async () => {
  let calls = 0;
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [{ uri: KB_URI, heading: '施法主链路', rank: 1, score: 0.3, lexical: 0.3, snippet: '...' }],
        latencyMs: 6,
        degraded: false,
        partial: true,
        error: 'source b timeout',
        sources: ['a', 'b'],
      };
    },
  };
  const answerer = {
    answer: async () => {
      calls += 1;
      return makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
    },
  } as unknown as LlmAnswerer;
  const logs: string[] = [];
  const service = new AnswerService({
    gateway,
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, EMPTY_DIGEST);
  assert.equal(result.abstain, 'low-score', '弃权语义不变');
  assert.equal(result.error, 'source b timeout', '弃权时不得丢失 partial 故障信息');
  assert.equal(result.degraded, false);
  assert.equal(result.partial, true);
  assert.deepEqual(result.sources, ['a', 'b']);
  assert.equal(calls, 0);
  assert.ok(logs.some((line) => line.includes('abstained reason=low-score')));
});

test('AnswerService：partial+error 且 fast 正常返回结果时同样带出 error', async () => {
  const digest = makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [
          { uri: KB_URI, heading: '施法主链路', rank: 1, score: 1, lexical: 1, snippet: '...' },
          { uri: KB_URI, heading: '对象池', rank: 2, score: 0.9, lexical: 0.9, snippet: '...' },
        ],
        latencyMs: 4,
        degraded: false,
        partial: true,
        error: 'source b down',
        sources: ['a', 'b'],
      };
    },
  };
  const service = new AnswerService({
    gateway,
    sections: kbStore(),
    fastAnswerer: fakeAnswerer(digest),
    deepAnswerer: fakeAnswerer(digest),
    mode: 'fast',
    citationCheck: 'off',
    log: () => {},
  });
  const result = await service.answer('施法链路');
  assert.deepEqual(result.answer, digest);
  assert.equal(result.mode, 'fast');
  assert.equal(result.degraded, false);
  assert.equal(result.error, 'source b down', '正常结果路径也必须透传 partial error');
  assert.equal(result.partial, true);
  assert.deepEqual(result.sources, ['a', 'b']);
});

test('AnswerService：answerability 阈值可由构造参数覆盖', async () => {
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [{ uri: KB_URI, heading: '施法主链路', rank: 1, score: 0.36, lexical: 0.04, snippet: '...' }],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
  const digest = makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
  let calls = 0;
  const answerer = {
    answer: async () => {
      calls += 1;
      return digest;
    },
  } as unknown as LlmAnswerer;

  const strict = new AnswerService({
    gateway,
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    citationCheck: 'off',
    log: () => {},
  });
  assert.equal((await strict.answer('施法链路')).abstain, 'low-lexical');

  const relaxed = new AnswerService({
    gateway,
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    citationCheck: 'off',
    answerabilityMinLexical: 0.03,
    log: () => {},
  });
  const result = await relaxed.answer('施法链路');
  assert.equal(result.abstain, undefined);
  assert.deepEqual(result.answer, digest);
  assert.equal(calls, 1);
});

test('config：answerability 默认值与 merge 覆盖', () => {
  assert.equal(defaultConfig().answer?.answerability, 'heuristic');
  assert.equal(defaultConfig().answer?.answerabilityMinLexical, 0.045);
  assert.equal(defaultConfig().answer?.answerabilityMinScore, 0.355);

  const dir = makeTempDir('synaptex-config-');
  try {
    const file = join(dir, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({ answer: { answerability: 'off', answerabilityMinLexical: 0.05 } }),
      'utf8',
    );
    const merged = loadConfig(file);
    assert.equal(merged.answer?.answerability, 'off');
    assert.equal(merged.answer?.answerabilityMinLexical, 0.05);
    // 未显式覆盖的字段保留默认值。
    assert.equal(merged.answer?.answerabilityMinScore, 0.355);
  } finally {
    cleanupTempDir(dir);
  }
});

// ---- M1.1 Task E：抽取式 fallback 的 citation 结构校验 ----

/** 每个 citation 都必须能解析到 store 中真实存在的 section。 */
function citationsResolve(store: SectionStore, digest: AnswerDigest): boolean {
  return digest.points.every((point) => point.citations.every((citation) => {
    const hash = citation.indexOf('#');
    if (hash <= 0) return false;
    const uri = citation.slice(0, hash);
    const heading = citation.slice(hash + 1);
    return (store.getSections(uri) ?? []).some((section) => section.heading === heading);
  }));
}

test('AnswerService：抽取式降级丢弃 store 中不存在的 snippet 候选，保留有效点', async () => {
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [
          { uri: KB_URI, heading: '已删除章节', rank: 1, score: 0.95, lexical: 0.95, snippet: '施法链路已删除章节：对象池复用规则。' },
          { uri: KB_URI, heading: '施法主链路', rank: 2, score: 0.9, lexical: 0.9, snippet: '...' },
        ],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
  const store = kbStore({ main: '施法链路从 UI 输入开始，经过逻辑校验，然后 Cast 并通知表现层。' });
  // fast 返回 citation 缺失的点（被结构校验丢弃），deep 抛错 → 走最终抽取式降级。
  const fast = fakeAnswerer(makeDigest([{ text: '引用缺失章节', citations: [`${KB_URI}#已删除章节`] }]));
  const deep = { answer: async () => { throw new Error('timeout'); } } as unknown as LlmAnswerer;
  const logs: string[] = [];
  const service = new AnswerService({
    gateway,
    sections: store,
    fastAnswerer: fast,
    deepAnswerer: deep,
    mode: 'auto',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.equal(result.degraded, true);
  assert.ok(result.answer.points.length > 0);
  assert.ok(citationsResolve(store, result.answer), '最终 citation 必须能解析到 store section');
  assert.ok(result.answer.points.every((point) => point.citations.every((citation) => !citation.includes('已删除章节'))));
  assert.deepEqual(result.answer.citations, [...new Set(result.answer.points.flatMap((point) => point.citations))]);
  assert.ok(logs.some((line) => line === 'extractive fallback candidates=1/2'));
});

test('AnswerService：抽取式降级候选全部指向缺失 section 时返回空答案', async () => {
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [
          { uri: KB_URI, heading: '已删除章节', rank: 1, score: 0.95, lexical: 0.95, snippet: '施法链路已删除章节：对象池复用规则。' },
        ],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
  const answerer = { answer: async () => { throw new Error('llm down'); } } as unknown as LlmAnswerer;
  const logs: string[] = [];
  const service = new AnswerService({
    gateway,
    sections: kbStore(),
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'auto',
    log: (message) => logs.push(message),
  });
  const result = await service.answer('施法链路');
  assert.equal(result.degraded, true);
  assert.deepEqual(result.answer, EMPTY_DIGEST);
  assert.ok(result.error?.includes('fast failed'));
  assert.ok(result.error?.includes('deep failed'));
  assert.ok(logs.some((line) => line === 'extractive fallback candidates=0/1'));
});

test('AnswerService：抽取式降级不让缺失候选占用抽取名额（有效候选仍保留）', async () => {
  const missingHeadings = ['缺失甲', '缺失乙', '缺失丙', '缺失丁', '缺失戊'];
  const missingSnippets = ['对象池', '流程', '配置', '细节', '约束'].map((word) => `施法链路${word}说明`);
  const gateway: GatewayRunner = {
    async search(query) {
      return {
        query,
        results: [
          ...missingHeadings.map((heading, index) => ({
            uri: KB_URI,
            heading,
            rank: index + 1,
            score: 0.95 - index * 0.01,
            lexical: 0.95 - index * 0.01,
            snippet: missingSnippets[index] ?? '',
          })),
          { uri: KB_URI, heading: '施法主链路', rank: 6, score: 0.9, lexical: 0.9, snippet: '...' },
        ],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
  // 有效候选正文是单句 300 字，词面得分低于 5 个 snippet 候选；
  // 若缺失候选不剔除，会占满 5 个抽取名额，结构校验后变成空答案。
  const longMain = `施法链路${'配置流程'.repeat(74)}`;
  const store: SectionStore = {
    getSections: (uri) => (uri === KB_URI
      ? [{ uri: KB_URI, heading: '施法主链路', level: 2, text: longMain }]
      : null),
  };
  const answerer = { answer: async () => { throw new Error('llm down'); } } as unknown as LlmAnswerer;
  const service = new AnswerService({
    gateway,
    sections: store,
    fastAnswerer: answerer,
    deepAnswerer: answerer,
    mode: 'fast',
    log: () => {},
  });
  const result = await service.answer('施法链路');
  assert.equal(result.degraded, true);
  assert.equal(result.answer.points.length, 1);
  assert.deepEqual(result.answer.citations, [MAIN_CITATION]);
});

// ---- M1.2 Task C：检索上下文（project/scopes）接线 ----

test('AnswerService：context 透传到 gateway 与 fast answerer', async () => {
  const context: SearchContext = { project: 'p2', scopes: ['global'] };
  const searchContexts: Array<SearchContext | undefined> = [];
  const answererContexts: Array<SearchContext | undefined> = [];
  const digest = makeDigest([{ text: '施法从 UI 输入开始', citations: [MAIN_CITATION] }]);
  const gateway: GatewayRunner = {
    async search(query, _topK, ctx) {
      searchContexts.push(ctx);
      return {
        query,
        results: [{ uri: KB_URI, heading: '施法主链路', rank: 1, score: 1, lexical: 1, snippet: '...' }],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
  const fast = {
    async answer(_query: string, _sections: readonly unknown[], ctx?: SearchContext) {
      answererContexts.push(ctx);
      return digest;
    },
  } as unknown as LlmAnswerer;
  const service = new AnswerService({
    gateway,
    sections: kbStore(),
    fastAnswerer: fast,
    deepAnswerer: fast,
    mode: 'fast',
    citationCheck: 'off',
    answerability: 'off',
  });
  await service.answer('施法链路', 7, 'fast', context);
  assert.deepEqual(searchContexts, [context]);
  assert.deepEqual(answererContexts, [context]);
});

test('DshAnswerer：knowledge_search 闭包使用本次请求 context（不串请求）', async () => {
  const calls: Array<SearchContext | undefined> = [];
  const gateway: GatewayRunner = {
    async search(query, _topK, context) {
      calls.push(context);
      return { query, results: [], latencyMs: 1, degraded: false };
    },
  };
  const answerer = new DshAnswerer({ gateway, useTools: true, log: () => undefined });
  const state = new ToolState({ maxToolCalls: 6, maxSearchCalls: 4, maxExpandCalls: 2 });
  const capture = async (context: SearchContext): Promise<any> => {
    const tools = new Map<string, any>();
    const agentCtx = {
      tools: {
        register: (tool: any) => tools.set(tool.name, tool),
        schemas: () => [],
        restrict: () => undefined,
      },
    };
    await (answerer as any).registerTools(agentCtx, state, true, context);
    return tools.get('knowledge_search');
  };
  const first = await capture({ project: 'p1', scopes: ['project'] });
  const second = await capture({ project: 'p2', scopes: ['global'] });
  assert.ok(first && second);
  await first.execute({ query: 'q1' }, {});
  await second.execute({ query: 'q2' }, {});
  assert.deepEqual(calls, [
    { project: 'p1', scopes: ['project'] },
    { project: 'p2', scopes: ['global'] },
  ]);
});

test('DshAnswerer.answer：每次请求把 context 传给 registerTools（fake runtime，不 boot DSH）', async () => {
  const calls: Array<SearchContext | undefined> = [];
  const gateway: GatewayRunner = {
    async search(query, _topK, context) {
      calls.push(context);
      return { query, results: [], latencyMs: 1, degraded: false };
    },
  };
  const answerer = new DshAnswerer({
    gateway,
    sections: { getSections: () => null },
    useTools: true,
    log: () => undefined,
    timeoutMs: 500,
    boot: async () => ({ ...runtime, async dispose() {} }),
  });
  const toolsBySession = new Map<string, Map<string, any>>();
  const runtime = {
    ctx: {
      get: () => ({
        create: async (options: any) => {
          const tools = new Map<string, any>();
          const agentCtx = {
            tools: {
              register: (tool: any) => tools.set(tool.name, tool),
              schemas: () => [],
              restrict: () => undefined,
            },
          };
          await options.setup(agentCtx);
          toolsBySession.set(options.sessionId, tools);
          return {
            agent: { followup: () => undefined, whenIdle: async () => undefined },
            dispose: async () => undefined,
          };
        },
      }),
      on: () => () => undefined,
    },
  };
  // 没有 assistant 文本时 answer 会抛错，但 setup 已执行；本用例只验证 context 闭包接线。
  await answerer.answer('q', [], { project: 'p9', scopes: ['global'] }).catch(() => undefined);
  const tools = [...toolsBySession.values()][0];
  assert.ok(tools);
  await tools.get('knowledge_search')?.execute({ query: 'x' }, {});
  assert.deepEqual(calls, [{ project: 'p9', scopes: ['global'] }]);
});

test('LlmAnswerer：接受并忽略 context（空 sections 直接返回空答案，不发请求）', async () => {
  const answerer = new LlmAnswerer({
    baseUrl: 'http://llm.local/v1',
    model: 'm',
    apiKey: 'k',
    fetchImpl: (async () => { throw new Error('should not fetch'); }) as typeof fetch,
  });
  assert.deepEqual(await answerer.answer('缺失内容', [], { project: 'p1', scopes: ['global'] }), {
    points: [], citations: [], chars: 0, tokensEstimate: 0,
  });
});
