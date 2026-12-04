import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createHttpServer, type HttpIndex } from '../src/http.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';

function fakeGateway(): GatewayRunner {
  return {
    async search(query: string): Promise<SearchResponse> {
      return {
        query,
        results: [
          {
            uri: 'viking://kb/A.md',
            heading: '技能施法主链路',
            rank: 1,
            score: 0.9,
            lexical: 0.5,
            snippet: '片段',
          },
        ],
        latencyMs: 12,
        degraded: false,
      };
    },
  };
}

function fakeIndex(): HttpIndex & {
  retrievalLogs: Array<{ query: string; latencyMs: number; degraded: boolean }>;
  feedbacks: Array<{ queryId: number | null; usedIds: readonly string[]; negative: boolean }>;
} {
  const retrievalLogs: Array<{ query: string; latencyMs: number; degraded: boolean }> = [];
  const feedbacks: Array<{ queryId: number | null; usedIds: readonly string[]; negative: boolean }> = [];
  return {
    retrievalLogs,
    feedbacks,
    counts: () => ({ documents: 1, sections: 2 }),
    getSections(uri) {
      return [{ uri, heading: '技能施法主链路', level: 2, text: '完整 section 正文' }];
    },
    logRetrieval(query, _resultsJson, latencyMs, degraded) {
      retrievalLogs.push({ query, latencyMs, degraded });
      return 7;
    },
    logFeedback(queryId, usedIds, negative) {
      feedbacks.push({ queryId, usedIds, negative });
    },
  };
}

async function withServer(
  run: (base: string, index: ReturnType<typeof fakeIndex>) => Promise<void>,
): Promise<void> {
  const index = fakeIndex();
  const server = createHttpServer({
    gateway: fakeGateway(),
    config: defaultConfig(),
    index,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`, index);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('GET /api/index/status 返回索引计数', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/index/status`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { built: boolean; documents: number; sections: number };
    assert.deepEqual(body, { built: true, documents: 1, sections: 2 });
  });
});

test('GET /api/section 返回完整 section 正文', async () => {
  await withServer(async (base) => {
    const url = new URL(`${base}/api/section`);
    url.searchParams.set('uri', 'viking://kb/A.md');
    url.searchParams.set('heading', '技能施法主链路');
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { text: string; heading: string };
    assert.equal(body.heading, '技能施法主链路');
    assert.equal(body.text, '完整 section 正文');

    const missing = await fetch(`${base}/api/section?uri=viking://kb/A.md&heading=nope`);
    assert.equal(missing.status, 404);
  });
});

test('POST /api/search 写检索日志并返回 queryId', async () => {
  await withServer(async (base, index) => {
    const response = await fetch(`${base}/api/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '技能施法主链路' }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { queryId?: number };
    assert.equal(body.queryId, 7);
    assert.equal(index.retrievalLogs.length, 1);
    assert.equal(index.retrievalLogs[0]?.query, '技能施法主链路');
  });
});

test('POST /api/feedback 校验并写入反馈', async () => {
  await withServer(async (base, index) => {
    const response = await fetch(`${base}/api/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queryId: 7, usedIds: ['viking://kb/A.md#技能施法主链路'], negative: false }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(index.feedbacks.length, 1);
    assert.equal(index.feedbacks[0]?.queryId, 7);
    assert.equal(index.feedbacks[0]?.negative, false);

    const bad = await fetch(`${base}/api/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queryId: 'x' }),
    });
    assert.equal(bad.status, 400);
  });
});
