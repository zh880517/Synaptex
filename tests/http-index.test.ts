import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { defaultConfig, resolveSources } from '../src/config.js';
import { createHttpServer, type HttpIndex } from '../src/server/index.js';
import { sourceOrigin } from '../src/kb/pointer.js';
import type { AppConfig, GatewayRunner, SearchContext, SearchResponse } from '../src/types.js';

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

interface FakeIndexOptions {
  /** 模拟 IndexStore.countsBySource()；不传则模拟“没有该方法的旧实现”。 */
  countsBySource?: Array<{ sourceId: string; documents: number; sections: number }>;
}

function fakeIndex(options: FakeIndexOptions = {}): HttpIndex & {
  retrievalLogs: Array<{
    query: string;
    latencyMs: number;
    degraded: boolean;
    context?: SearchContext;
  }>;
  feedbacks: Array<{ queryId: number | null; usedIds: readonly string[]; negative: boolean }>;
} {
  const retrievalLogs: Array<{
    query: string;
    latencyMs: number;
    degraded: boolean;
    context?: SearchContext;
  }> = [];
  const feedbacks: Array<{ queryId: number | null; usedIds: readonly string[]; negative: boolean }> = [];
  const counts = options.countsBySource
    ? {
      documents: options.countsBySource.reduce((sum, item) => sum + item.documents, 0),
      sections: options.countsBySource.reduce((sum, item) => sum + item.sections, 0),
    }
    : { documents: 1, sections: 2 };
  return {
    retrievalLogs,
    feedbacks,
    counts: () => ({ ...counts }),
    ...(options.countsBySource ? { countsBySource: () => options.countsBySource! } : {}),
    getSections(uri) {
      return [{ uri, heading: '技能施法主链路', level: 2, text: '完整 section 正文' }];
    },
    logRetrieval(query, _resultsJson, latencyMs, degraded, context) {
      retrievalLogs.push({ query, latencyMs, degraded, context });
      return 7;
    },
    logFeedback(queryId, usedIds, negative) {
      feedbacks.push({ queryId, usedIds, negative });
    },
  };
}

/** 显式多 source 配置（HTTP /api/config 脱敏输出用）。 */
function configWithSources(count: number): AppConfig {
  const sources = Array.from({ length: count }, (_unused, index) => ({
    id: `s${index + 1}`,
    baseUrl: `http://kb-${index + 1}.local`,
    kbUri: `viking://kb/${index + 1}`,
    project: `p${index + 1}`,
    scope: (index === count - 1 && count > 1 ? 'global' : 'project') as 'project' | 'global',
    enabled: true,
  }));
  return { ...defaultConfig(), sources };
}

async function withServer(
  run: (base: string, index: ReturnType<typeof fakeIndex>) => Promise<void>,
  options: { config?: AppConfig; index?: FakeIndexOptions } = {},
): Promise<void> {
  const index = fakeIndex(options.index);
  const server = createHttpServer({
    gateway: fakeGateway(),
    config: options.config ?? defaultConfig(),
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

test('GET /api/knowledge 使用 Markdown H1 作为文档标题', async () => {
  const config = defaultConfig();
  const source = resolveSources(config)[0]!;
  const uri = 'viking://kb/title.md';
  await withServer(async (base, index) => {
    index.listDocumentUris = () => [uri];
    index.getDocument = (requested, sourceId = source.id) => requested === uri && sourceId === source.id
      ? {
        origin: sourceOrigin(source), contentHash: 'hash', content: '# 文档主题\n\n## 章节\n正文',
        modTime: null, size: 24, sourceId: source.id, project: source.project,
      }
      : null;
    index.getSections = requested => requested === uri
      ? [{ uri, heading: '章节', level: 2, text: '正文' }]
      : [];
    const response = await fetch(`${base}/api/knowledge`);
    assert.equal(response.status, 200);
    const body = await response.json() as { documents: Array<{ title: string; sections: number }> };
    assert.deepEqual(body.documents.map(item => ({ title: item.title, sections: item.sections })), [
      { title: '文档主题', sections: 1 },
    ]);
  }, { config });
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

test('GET /api/index/status：countsBySource 只有 1 个 source 时保持旧 JSON', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/index/status`);
    assert.equal(response.status, 200);
    assert.deepEqual(
      await response.json(),
      { built: true, documents: 1, sections: 2 },
    );
  }, { index: { countsBySource: [{ sourceId: 'default', documents: 1, sections: 2 }] } });
});

test('GET /api/index/status：实际多 source 时追加 sources', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/index/status`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      built: true,
      documents: 4,
      sections: 6,
      sources: [
        { id: 'a', documents: 1, sections: 2 },
        { id: 'b', documents: 3, sections: 4 },
      ],
    });
  }, {
    index: {
      countsBySource: [
        { sourceId: 'a', documents: 1, sections: 2 },
        { sourceId: 'b', documents: 3, sections: 4 },
      ],
    },
  });
});

test('GET /api/config：显式单 source 保持旧 JSON（不含 sources）', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/config`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(Object.hasOwn(body, 'sources'), false);
    assert.deepEqual(body, {
      openviking: {
        baseUrl: defaultConfig().openviking.baseUrl,
        kbUri: defaultConfig().openviking.kbUri,
        project: defaultConfig().openviking.project,
      },
      gateway: { topK: defaultConfig().gateway.topK },
    });
  }, { config: configWithSources(1) });
});

test('GET /api/config：显式多 source 时返回脱敏 sources（不含 baseUrl/enabled）', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/config`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      sources?: Array<{ id: string; project: string; scope: string; kbUri: string }>;
    };
    assert.deepEqual(body.sources, [
      { id: 's1', project: 'p1', scope: 'project', kbUri: 'viking://kb/1' },
      { id: 's2', project: 'p2', scope: 'global', kbUri: 'viking://kb/2' },
    ]);
    const payload = JSON.stringify(body);
    assert.equal(payload.includes('kb-1.local'), false);
    assert.equal(payload.includes('enabled'), false);
  }, { config: configWithSources(2) });
});

test('POST /api/search 把请求 context 写入检索日志', async () => {
  await withServer(async (base, index) => {
    const response = await fetch(`${base}/api/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '技能施法主链路', project: ' p1 ', scopes: ['global', 'global'] }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(index.retrievalLogs[0]?.context, { project: 'p1', scopes: ['global'] });
  });
});

test('POST /api/search 未给 project/scopes 时检索日志 context 为 undefined', async () => {
  await withServer(async (base, index) => {
    const response = await fetch(`${base}/api/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '技能施法主链路' }),
    });
    assert.equal(response.status, 200);
    assert.equal(index.retrievalLogs[0]?.context, undefined);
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

test('section refuses ambiguous title and stale pointer', async () => {
  await withServer(async (base, index) => {
    index.getSections = uri => ['first','second'].map(sectionId => ({ uri, heading: 'same', sectionId, text: sectionId, level: 2 }));
    const url = base + '/api/section?uri=doc&heading=same';
    assert.equal((await fetch(url)).status, 409);
    assert.equal((await fetch(url + '&sectionId=old')).status, 404);
    assert.equal((await (await fetch(url + '&sectionId=second')).json() as { text: string }).text, 'second');
  });
});
