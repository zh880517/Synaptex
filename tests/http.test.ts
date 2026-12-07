import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type {
  AnswerMode,
  AnswerRunner,
  GatewayRunner,
  SearchContext,
  SearchHit,
  SearchResponse,
} from '../src/types.js';

const config = defaultConfig();

/** 记录网关收到的 context，用于断言 HTTP 解析/透传。 */
const gatewayCalls: Array<{ query: string; topK?: number; context?: SearchContext }> = [];
/** 记录 /api/answer 收到的参数。 */
const answerCalls: Array<{ query: string; topK?: number; mode?: AnswerMode; context?: SearchContext }> = [];

/** 内存假网关：不访问真实 OpenViking。 */
const fakeGateway: GatewayRunner = {
  async search(query: string, topK?: number, context?: SearchContext): Promise<SearchResponse> {
    gatewayCalls.push({ query, topK, context });
    if (query === '降级查询') {
      return { query, results: [], latencyMs: 7, degraded: true, error: 'kb unavailable' };
    }
    const limit = topK ?? 2;
    const results: SearchHit[] = Array.from({ length: limit }, (_unused, index) => ({
      uri: `viking://resources/mlbb/battle/doc-${index + 1}`,
      heading: `章节 ${index + 1}`,
      rank: index + 1,
      score: 1 - index * 0.1,
      lexical: 0.5,
      snippet: `片段 ${index + 1}`,
    }));
    return { query, results, latencyMs: 3, degraded: false };
  },
};

const fakeAnswer: AnswerRunner = {
  async answer(query, topK, mode, context) {
    answerCalls.push({ query, topK, mode, context });
    return {
      query,
      answer: { points: [], citations: [], chars: 0, tokensEstimate: 0 },
      results: [],
      latencyMs: 1,
      degraded: false,
    };
  },
};

function postSearch(body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

let server: Server;
let baseUrl = '';

describe('createHttpServer', () => {
  before(async () => {
    server = createHttpServer({ gateway: fakeGateway, config, answer: fakeAnswer });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('GET /health 返回状态与项目信息', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    const body = (await res.json()) as {
      status: string;
      project: string;
      kbUri: string;
      serverTime: string;
    };
    assert.equal(body.status, 'ok');
    assert.equal(body.project, config.openviking.project);
    assert.equal(body.kbUri, config.openviking.kbUri);
    assert.equal(Number.isNaN(Date.parse(body.serverTime)), false);
  });

  it('GET /api/config 只返回非敏感配置', async () => {
    const res = await fetch(`${baseUrl}/api/config`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      openviking: { baseUrl: string; kbUri: string; project: string };
      gateway: { topK: number };
    };
    assert.deepEqual(body, {
      openviking: {
        baseUrl: config.openviking.baseUrl,
        kbUri: config.openviking.kbUri,
        project: config.openviking.project,
      },
      gateway: { topK: config.gateway.topK },
    });
  });

  it('GET / 返回本地检索页面', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
    const html = await res.text();
    assert.match(html, /Synaptex/);
    assert.match(html, /id="query"/);
    assert.match(html, /\/api\/search/);
  });

  it('POST /api/search 返回检索结果', async () => {
    const res = await postSearch({ query: '技能施法主链路' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    const body = (await res.json()) as SearchResponse;
    assert.equal(body.query, '技能施法主链路');
    assert.equal(body.degraded, false);
    assert.equal(Array.isArray(body.results), true);
    assert.ok(body.results.length > 0);
    // 单 source 响应形状逐字不变：不出现 sources/partial 等新键。
    assert.deepEqual(Object.keys(body).sort(), ['degraded', 'latencyMs', 'query', 'results']);
    const first = body.results[0];
    assert.ok(first);
    assert.deepEqual(Object.keys(first).sort(), [
      'heading',
      'lexical',
      'rank',
      'score',
      'snippet',
      'uri',
    ]);
    assert.equal(typeof first.heading, 'string');
    assert.equal(typeof first.uri, 'string');
  });

  it('POST /api/search 透传 topK', async () => {
    const res = await postSearch({ query: '章节', topK: 1 });
    assert.equal(res.status, 200);
    const body = (await res.json()) as SearchResponse;
    assert.equal(body.results.length, 1);
  });

  it('POST /api/search 解析并透传 project/scopes（trim + 去重）', async () => {
    const offset = gatewayCalls.length;
    const res = await postSearch({
      query: '章节',
      project: '  mltrunk  ',
      scopes: ['global', 'global', 'project'],
    });
    assert.equal(res.status, 200);
    assert.equal(gatewayCalls.length, offset + 1);
    assert.deepEqual(gatewayCalls[offset]?.context, { project: 'mltrunk', scopes: ['global', 'project'] });
  });

  it('POST /api/search 未给 project/scopes 时不构造 context', async () => {
    const offset = gatewayCalls.length;
    const res = await postSearch({ query: '章节' });
    assert.equal(res.status, 200);
    assert.equal(gatewayCalls[offset]?.context, undefined);
  });

  it('POST /api/search 校验 project/scopes', async () => {
    const invalidBodies: Array<Record<string, unknown>> = [
      { query: '章节', project: '' },
      { query: '章节', project: '   ' },
      { query: '章节', project: 123 },
      { query: '章节', scopes: [] },
      { query: '章节', scopes: 'project' },
      { query: '章节', scopes: ['project', 'other'] },
      { query: '章节', scopes: [1] },
    ];
    for (const body of invalidBodies) {
      const res = await postSearch(body);
      assert.equal(res.status, 400, `body=${JSON.stringify(body)}`);
      const payload = (await res.json()) as { error: string };
      assert.equal(typeof payload.error, 'string');
    }
  });

  it('POST /api/answer 解析并透传 project/scopes', async () => {
    const offset = answerCalls.length;
    const res = await fetch(`${baseUrl}/api/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '章节', mode: 'fast', project: 'mltrunk', scopes: ['project'] }),
    });
    assert.equal(res.status, 200);
    assert.equal(answerCalls.length, offset + 1);
    assert.equal(answerCalls[offset]?.query, '章节');
    assert.equal(answerCalls[offset]?.mode, 'fast');
    assert.deepEqual(answerCalls[offset]?.context, { project: 'mltrunk', scopes: ['project'] });
  });

  it('POST /api/answer 非法 scopes 返回 400', async () => {
    const res = await fetch(`${baseUrl}/api/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '章节', scopes: [] }),
    });
    assert.equal(res.status, 400);
  });

  it('POST /api/search 透传降级信息', async () => {
    const res = await postSearch({ query: '降级查询' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as SearchResponse;
    assert.equal(body.degraded, true);
    assert.equal(body.error, 'kb unavailable');
    assert.deepEqual(body.results, []);
  });

  it('POST /api/search 校验 query', async () => {
    for (const body of [{}, { query: '' }, { query: '   ' }, { query: 123 }]) {
      const res = await postSearch(body);
      assert.equal(res.status, 400, `body=${JSON.stringify(body)}`);
      const payload = (await res.json()) as { error: string };
      assert.equal(typeof payload.error, 'string');
    }
  });

  it('POST /api/search 校验 topK', async () => {
    for (const topK of [0, -1, 1.5, 51, '3']) {
      const res = await postSearch({ query: '章节', topK });
      assert.equal(res.status, 400, `topK=${String(topK)}`);
    }
  });

  it('POST /api/search 拒绝非法 JSON', async () => {
    for (const body of ['not json', '[]', 'null', '']) {
      const res = await postSearch(body);
      assert.equal(res.status, 400, `body=${JSON.stringify(body)}`);
    }
  });

  it('POST /api/search 拒绝超过 64KB 的请求体', async () => {
    const res = await postSearch({ query: 'x'.repeat(70 * 1024) });
    assert.equal(res.status, 413);
  });

  it('方法不匹配返回 405', async () => {
    const getSearch = await fetch(`${baseUrl}/api/search`);
    assert.equal(getSearch.status, 405);
    assert.equal(getSearch.headers.get('allow'), 'POST');
    const postHealth = await fetch(`${baseUrl}/health`, { method: 'POST' });
    assert.equal(postHealth.status, 405);
    assert.equal(postHealth.headers.get('allow'), 'GET');
  });

  it('未知路径返回 404 JSON', async () => {
    const res = await fetch(`${baseUrl}/nope`);
    assert.equal(res.status, 404);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    const body = (await res.json()) as { error: string; path: string };
    assert.equal(body.error, 'not found');
    assert.equal(body.path, '/nope');
  });
});
