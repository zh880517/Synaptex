import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { describe, it } from 'node:test';
import { AnswerService } from '../src/answer/service.js';
import type { CacheLogEntry } from '../src/cache/log.js';
import { defaultConfig } from '../src/config.js';
import { Gateway } from '../src/gateway.js';
import { createHttpServer, type HttpIndex } from '../src/server/index.js';
import type { AnswerDigest, GatewayRunner, KbClient, KbDoc, SearchResponse, SectionStore } from '../src/types.js';
import type { Answerer } from '../src/answer/types.js';

const CONFIG = {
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

const DOC: KbDoc = {
  uri: 'viking://resources/t05.md',
  score: 0.9,
  content: '# T05\n\n## Cache\nTransport isolation.\n',
};

const ANSWER_URI = 'viking://kb/t05.md';
const ANSWER_CITATION = `${ANSWER_URI}#答案`;
const ANSWER_TEXT = '答案来自稳定的 section 正文。';
const ANSWER: AnswerDigest = {
  points: [{ text: ANSWER_TEXT, citations: [ANSWER_CITATION] }],
  citations: [ANSWER_CITATION],
  chars: ANSWER_TEXT.length,
  tokensEstimate: Math.ceil(ANSWER_TEXT.length / 2),
};

describe('T05 cache lifecycle, logs and revision isolation', () => {
  it('Gateway logs hit/miss/coalesced/stale/bypass without sensitive payloads', async () => {
    const logs: CacheLogEntry[] = [];
    const controller = new AbortController();
    let calls = 0;
    let release!: (docs: KbDoc[]) => void;
    const pending = new Promise<KbDoc[]>(resolve => { release = resolve; });
    const client: KbClient = {
      async find() {
        calls += 1;
        return calls === 1 ? pending : [DOC];
      },
    };
    const gateway = new Gateway({
      client,
      config: CONFIG,
      documentRevision: controller.signal,
      retrievalCache: { enabled: true, ttlMs: 0 },
      cacheLog: entry => logs.push(entry),
    });

    const first = gateway.search(' secret query ');
    const second = gateway.search('secret   query');
    release([DOC]);
    await Promise.all([first, second]);
    await gateway.search('secret query');
    controller.abort();
    await gateway.search('secret query');

    const statuses = logs.map(entry => entry.cacheStatus);
    assert.ok(statuses.includes('miss'));
    assert.ok(statuses.includes('coalesced'));
    assert.ok(statuses.includes('stale'));
    assert.ok(statuses.includes('bypass'));
    for (const entry of logs) {
      assert.deepEqual(Object.keys(entry).sort(), [
        'cacheAgeMs', 'cacheKeyVersion', 'cacheLayer', 'cacheReason', 'cacheStatus',
        'coalesced', 'savedCalls',
      ]);
      assert.equal(JSON.stringify(entry).includes('secret'), false);
    }
    assert.equal(calls, 3, '过期 miss 和 revision bypass 都必须实际调用下游');
    await gateway.dispose();
  });

  it('AnswerService abort clears its cache and prevents reuse after revision changes', async () => {
    const controller = new AbortController();
    const logs: CacheLogEntry[] = [];
    const store: SectionStore = {
      getSections: () => [{ uri: ANSWER_URI, heading: '答案', level: 2, text: ANSWER_TEXT }],
    };
    let searches = 0;
    let answerCalls = 0;
    const gateway: GatewayRunner = {
      documentRevision: controller.signal,
      sectionsFor: () => store,
      async search(query): Promise<SearchResponse> {
        searches += 1;
        return {
          query,
          results: [{ uri: ANSWER_URI, heading: '答案', rank: 1, score: 1, lexical: 1, snippet: ANSWER_TEXT }],
          latencyMs: 1,
          degraded: false,
        };
      },
    };
    const answerer: Answerer = {
      async answer() {
        answerCalls += 1;
        return ANSWER;
      },
    };
    const service = new AnswerService({
      gateway,
      sections: store,
      fastAnswerer: answerer,
      deepAnswerer: answerer,
      mode: 'fast',
      citationCheck: 'off',
      modelId: 't05-model',
      promptVersion: 't05-prompt',
      answerCache: { enabled: true, maxEntries: 4, ttlMs: 10_000 },
      answerCachePolicy: () => true,
      cacheLog: entry => logs.push(entry),
    });

    await service.answer('private answer query');
    await service.answer('private answer query');
    assert.equal(searches, 1);
    assert.equal(answerCalls, 1);
    controller.abort();
    await service.answer('private answer query');
    assert.equal(searches, 2, 'revision abort 后必须重新检索');
    assert.equal(answerCalls, 2, 'revision abort 后不得复用旧答案');
    assert.ok(logs.some(entry => entry.cacheStatus === 'hit'));
    assert.ok(logs.some(entry => entry.cacheStatus === 'bypass' && entry.cacheReason === 'revision'));
    assert.equal(logs.some(entry => JSON.stringify(entry).includes('private')), false);
    await service.dispose();
  });

  it('新 AnswerService 实例不会读取旧实例的答案缓存', async () => {
    const store: SectionStore = {
      getSections: () => [{ uri: ANSWER_URI, heading: '答案', level: 2, text: ANSWER_TEXT }],
    };
    let searches = 0;
    let answerCalls = 0;
    const gateway: GatewayRunner = {
      sectionsFor: () => store,
      async search(query): Promise<SearchResponse> {
        searches += 1;
        return {
          query,
          results: [{ uri: ANSWER_URI, heading: '答案', rank: 1, score: 1, lexical: 1, snippet: ANSWER_TEXT }],
          latencyMs: 1,
          degraded: false,
        };
      },
    };
    const answerer: Answerer = {
      async answer() {
        answerCalls += 1;
        return ANSWER;
      },
    };
    const makeService = (): AnswerService => new AnswerService({
      gateway,
      sections: store,
      fastAnswerer: answerer,
      deepAnswerer: answerer,
      mode: 'fast',
      citationCheck: 'off',
      modelId: 't05-model',
      promptVersion: 't05-prompt',
      answerCache: { enabled: true, maxEntries: 4, ttlMs: 10_000 },
      answerCachePolicy: () => true,
    });
    const first = makeService();
    await first.answer('hot apply isolated answer');
    const second = makeService();
    await second.answer('hot apply isolated answer');

    assert.equal(searches, 2);
    assert.equal(answerCalls, 2);
    await first.dispose();
    await second.dispose();
  });

  it('HTTP queryId is added to a transport copy and never mutates the shared response', async () => {
    const shared: SearchResponse = {
      query: 'transport',
      results: [{ uri: ANSWER_URI, heading: '答案', rank: 1, score: 1, lexical: 1, snippet: ANSWER_TEXT }],
      latencyMs: 1,
      degraded: false,
    };
    let queryId = 0;
    const index: HttpIndex = {
      counts: () => ({ documents: 1, sections: 1 }),
      logRetrieval: () => ++queryId,
      logFeedback: () => undefined,
      getSections: () => null,
    };
    const server = createHttpServer({
      gateway: { search: async () => shared },
      config: defaultConfig(),
      index,
      log: null,
    });
    await listen(server);
    const address = server.address() as AddressInfo;
    try {
      const post = () => fetch(`http://127.0.0.1:${address.port}/api/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'transport' }),
      });
      const first = await (await post()).json() as SearchResponse;
      const second = await (await post()).json() as SearchResponse;
      assert.equal(first.queryId, 1);
      assert.equal(second.queryId, 2);
      assert.equal(shared.queryId, undefined);
    } finally {
      await close(server);
    }
  });
});

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}
