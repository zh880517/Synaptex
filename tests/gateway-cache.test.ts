import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

import { defaultConfig } from '../src/config.js';
import { FederatedGateway } from '../src/federation.js';
import { Gateway } from '../src/gateway.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpIndex } from '../src/server/index.js';
import type { GatewayConfig, KbClient, KbDoc, KbSource, SearchResponse } from '../src/types.js';

const CONFIG: GatewayConfig = {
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
  uri: 'viking://resources/mlbb/cache.md',
  score: 0.9,
  content: '# Cache\n\n## Retrieval cache\n\nGateway cache keeps complete results.\n',
};

function clientFor(
  next: () => KbDoc[] | Promise<KbDoc[]>,
  calls: { count: number },
): KbClient {
  return {
    async find() {
      calls.count += 1;
      return next();
    },
  };
}

function cachedGateway(
  next: () => KbDoc[] | Promise<KbDoc[]>,
  calls: { count: number },
  options: { documentRevision?: AbortSignal; maxEntries?: number } = {},
): Gateway {
  return new Gateway({
    client: clientFor(next, calls),
    config: CONFIG,
    ...(options.documentRevision === undefined ? {} : { documentRevision: options.documentRevision }),
    retrievalCache: { enabled: true, maxEntries: options.maxEntries ?? 16, ttlMs: 60_000 },
  });
}

describe('Gateway retrieval cache', () => {
  it('Gateway 默认关闭检索缓存，重复请求仍走下游', async () => {
    const calls = { count: 0 };
    const gateway = new Gateway({
      client: clientFor(() => [DOC], calls),
      config: CONFIG,
    });

    await gateway.search('default retrieval cache');
    await gateway.search('default retrieval cache');

    assert.equal(calls.count, 2);
  });

  it('同键并发只调用一次，并为每个调用返回独立深拷贝', async () => {
    const calls = { count: 0 };
    let release!: (docs: KbDoc[]) => void;
    const pending = new Promise<KbDoc[]>(resolve => { release = resolve; });
    const gateway = cachedGateway(() => pending, calls);

    const first = gateway.search(' cache query ', 3);
    const second = gateway.search('cache   query', 3);
    assert.equal(calls.count, 1);
    release([DOC]);
    const [left, right] = await Promise.all([first, second]);
    assert.equal(calls.count, 1);
    assert.equal(left.query, ' cache query ');
    assert.equal(right.query, 'cache   query');
    left.results[0]!.snippet = 'mutated';
    assert.notEqual(right.results[0]!.snippet, 'mutated');
    assert.notEqual(left.results, right.results);
  });

  it('不同 topK、project、scopes、workspaceScope、workspaceSeeds 和 federation 不命中', async () => {
    const calls = { count: 0 };
    const gateway = cachedGateway(() => [DOC], calls);
    await gateway.search('same', 1);
    await gateway.search('same', 2);
    await gateway.search('same', 2, { project: 'other' });
    await gateway.search('same', 2, { project: 'other', scopes: ['project'] });
    await gateway.search('same', 2, {
      project: 'other', scopes: ['project'], federation: true,
      workspaceScope: { sourceIds: ['default'], includeGlobal: false },
      workspaceSeeds: true,
    });
    assert.equal(calls.count, 5);

    const otherCalls = { count: 0 };
    const otherGateway = cachedGateway(() => [DOC], otherCalls);
    await otherGateway.search('same', 1);
    assert.equal(otherCalls.count, 1, '不同 Gateway 实例不共享 source snapshot 的缓存');
  });

  it('partial、error、degraded 和空结果不写入，健康结果写入', async () => {
    const calls = { count: 0 };
    let mode: 'empty' | 'healthy' = 'empty';
    const gateway = cachedGateway(() => mode === 'healthy' ? [DOC] : [], calls);
    const empty = await gateway.search('empty');
    assert.deepEqual(empty.results, []);
    mode = 'healthy';
    await gateway.search('empty');
    await gateway.search('empty');
    assert.equal(calls.count, 2, '空结果不写入，健康重试后才命中');

    const failedCalls = { count: 0 };
    const failed = cachedGateway(() => { throw new Error('upstream'); }, failedCalls);
    await failed.search('degraded');
    await failed.search('degraded');
    assert.equal(failedCalls.count, 2);

    let partialFailure = true;
    const partialCalls = { good: 0, bad: 0 };
    const good: KbClient = { async find() { partialCalls.good += 1; return [DOC]; } };
    const bad: KbClient = {
      async find() {
        partialCalls.bad += 1;
        if (partialFailure) throw new Error('partial upstream');
        return [DOC];
      },
    };
    const sources: KbSource[] = [
      { id: 'good', project: 'p', scope: 'project', client: good },
      { id: 'bad', project: 'p', scope: 'project', client: bad },
    ];
    const partialGateway = new Gateway({
      sources,
      defaultProject: 'p',
      config: CONFIG,
      retrievalCache: { enabled: true, ttlMs: 60_000 },
    });
    const partial = await partialGateway.search('partial');
    assert.equal(partial.partial, true);
    partialFailure = false;
    await partialGateway.search('partial');
    await partialGateway.search('partial');
    assert.deepEqual(partialCalls, { good: 2, bad: 2 });
  });

  it('documentRevision abort 清空缓存并禁止旧结果重新写入', async () => {
    const controller = new AbortController();
    const calls = { count: 0 };
    let release!: (docs: KbDoc[]) => void;
    let pending = new Promise<KbDoc[]>(resolve => { release = resolve; });
    const gateway = cachedGateway(() => pending, calls, { documentRevision: controller.signal });
    const inFlight = gateway.search('revision');
    assert.equal(calls.count, 1);
    controller.abort();
    release([DOC]);
    await inFlight;
    pending = Promise.resolve([DOC]);
    await gateway.search('revision');
    assert.equal(calls.count, 2);
  });

  it('HTTP router 追加的 queryId 不会进入 Gateway 缓存', async () => {
    const calls = { count: 0 };
    const gateway = cachedGateway(() => [DOC], calls);
    let nextQueryId = 0;
    const index: HttpIndex = {
      counts: () => ({ documents: 1, sections: 1 }),
      logRetrieval: () => ++nextQueryId,
      logFeedback: () => undefined,
      getSections: () => null,
    };
    const config = defaultConfig();
    const server = createHttpServer({ gateway, config, index });
    const address = await listen(server);
    try {
      const post = () => fetch(`${address}/api/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'transport cache' }),
      });
      const first = await (await post()).json() as SearchResponse;
      first.results[0]!.snippet = 'mutated outside';
      const second = await (await post()).json() as SearchResponse;
      assert.equal(calls.count, 1);
      assert.equal(first.queryId, 1);
      assert.equal(second.queryId, 2);
      assert.notEqual(second.results[0]!.snippet, 'mutated outside');
    } finally {
      await close(server);
    }
  });

  it('联邦 wrapper 的 toolRefs/federation 不会污染裸 Gateway 缓存', async () => {
    const calls = { count: 0 };
    const gateway = cachedGateway(() => [DOC], calls);
    let includeHit = true;
    let toolCalls = 0;
    const federated = new FederatedGateway({
      gateway,
      enabled: true,
      tools: [{
        id: 'memory',
        async search() {
          toolCalls += 1;
          return includeHit
            ? [{ toolId: 'memory', entryId: 'memory://1', title: 'Memory', snippet: 'hit', score: 0.8 }]
            : [];
        },
      }],
    });
    const first = await federated.search('federated cache', undefined, { federation: true });
    assert.equal(first.toolRefs?.length, 1);
    includeHit = false;
    const second = await federated.search('federated cache', undefined, { federation: true });
    assert.equal(calls.count, 1);
    assert.equal(toolCalls, 2);
    assert.equal(second.toolRefs, undefined);
    assert.ok(second.federation);
  });
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}
