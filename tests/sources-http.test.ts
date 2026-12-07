/**
 * M1.3 T2：HTTP 记忆工具适配器（HttpMemorySource）的真实行为测试。
 *
 * 覆盖 plan §4.2 测试清单：请求形状（POST / read_content:false / target_uri / limit /
 * score_threshold / headers / apiKeyEnv）、result.memories[] 与 resources[] 解析、
 * 标题/snippet 规则、空结果、HTTP 500、非 JSON、形状异常、超时真实 abort、
 * 网络失败映射、scopeMap 项目继承与零请求、quota/scoreThreshold 过滤、close 幂等。
 *
 * 全部用 tests/helpers/mock-memory-http.ts 起的真实 node:http server（127.0.0.1 随机端口），
 * 不依赖真实 OpenViking、不写文件、不碰用户目录。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  HttpMemorySource,
  type HttpMemorySourceOptions,
} from '../src/sources/http-memory.js';
import type { MemorySearchOptions, MemoryToolSource, ToolHit } from '../src/types.js';
import {
  sendJson,
  sendRaw,
  startMockMemoryHttpServer,
  type MockMemoryHandler,
  type MockMemoryHttpServer,
  type RecordedMemoryRequest,
} from './helpers/mock-memory-http.js';

const QUERY = 'M1.2 多 source 怎么实现';
const TARGET_URI = 'viking://user/default/memories';
const SCOPED_TARGET = 'viking://user/default/peers/github.com-zh880517-synaptex/memories';
const MEMORY_URI = 'viking://user/default/memories/cases/m1.2_live_gate.md';
const MEMORY_URI_2 = 'viking://user/default/memories/events/2026/12/06/federation_plan_delivered.md';
const DEFAULT_OPTIONS: MemorySearchOptions = { limit: 5, timeoutMs: 800 };
const EMPTY_RESULT = { status: 'ok', result: { memories: [] } };

/** 真实 OpenViking 记忆响应样本（字段对齐 evidence/http-find-memory-full.json，内容脱敏）。 */
const MEMORIES_SAMPLE = [
  {
    context_type: 'memory',
    uri: MEMORY_URI,
    level: 2,
    score: 0.7237,
    abstract: '# m1.2_live_gate\n\n真实环境 live 门禁记录。\n',
    tags: ['m1.2'],
  },
  {
    context_type: 'memory',
    uri: MEMORY_URI_2,
    level: 3,
    score: 0.42,
    abstract: '无标题摘要\n第二行内容',
    tags: [],
  },
];

function makeSource(url: string, options: Partial<HttpMemorySourceOptions> = {}): HttpMemorySource {
  return new HttpMemorySource({ id: 'ovmem', url, targetUri: TARGET_URI, ...options });
}

async function withServer<T>(
  handler: MockMemoryHandler,
  run: (server: MockMemoryHttpServer) => Promise<T>,
): Promise<T> {
  const server = await startMockMemoryHttpServer(handler);
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

function requestAt(server: MockMemoryHttpServer, index = 0): RecordedMemoryRequest {
  const request = server.requests[index];
  assert.ok(request, `缺少第 ${index} 个请求（共收到 ${server.requests.length} 个）`);
  return request;
}

function jsonBodyOf(request: RecordedMemoryRequest): Record<string, unknown> {
  const body = request.body;
  assert.equal(typeof body, 'object', '请求 body 应为 JSON 对象');
  assert.notEqual(body, null, '请求 body 不应为 null');
  assert.equal(Array.isArray(body), false, '请求 body 不应为数组');
  return body as Record<string, unknown>;
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10);
      timer.unref();
    });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

// ---------------------------------------------------------------------------
// 正常解析 / 标题 / snippet
// ---------------------------------------------------------------------------

test('result.memories[] → ToolHit[]：uri/score/abstract 逐字段映射', async () => {
  await withServer(
    (_request, response) => sendJson(response, { status: 'ok', result: { memories: MEMORIES_SAMPLE } }),
    async (server) => {
      const source = makeSource(server.url);
      const hits = await source.search(QUERY, DEFAULT_OPTIONS);
      assert.equal(hits.length, 2);
      // 标题来源 1：abstract 首个 `# x` 行；snippet 压缩空白后 ≤240。
      assert.deepEqual(hits[0], {
        toolId: 'ovmem',
        entryId: MEMORY_URI,
        title: 'm1.2_live_gate',
        snippet: '# m1.2_live_gate 真实环境 live 门禁记录。',
        score: 0.7237,
      } satisfies ToolHit);
      // 标题来源 2：abstract 无标题行 → uri basename（去 .md）。
      assert.deepEqual(hits[1], {
        toolId: 'ovmem',
        entryId: MEMORY_URI_2,
        title: 'federation_plan_delivered',
        snippet: '无标题摘要 第二行内容',
        score: 0.42,
      } satisfies ToolHit);
    },
  );
});

test('请求形状只读：POST searchPath，body 固定 read_content:false 且透传 query/target_uri/limit', async () => {
  await withServer(
    (_request, response) => sendJson(response, EMPTY_RESULT),
    async (server) => {
      await makeSource(server.url).search(QUERY, { limit: 7, timeoutMs: 800 });
      assert.equal(server.requests.length, 1);
      const request = requestAt(server);
      // 只读断言：只收到一次 POST 到搜索路径，没有其它 method/path。
      assert.equal(request.method, 'POST');
      assert.equal(request.path, '/api/v1/search/find');
      assert.equal(request.headers['content-type'], 'application/json');
      assert.equal(request.headers['x-api-key'], undefined, '未配置 apiKeyEnv 时不得带鉴权头');
      assert.deepEqual(jsonBodyOf(request), {
        query: QUERY,
        target_uri: TARGET_URI,
        limit: 7,
        read_content: false,
      });
    },
  );
});

test('自定义 searchPath + url 尾斜杠归一化', async () => {
  await withServer(
    (_request, response) => sendJson(response, EMPTY_RESULT),
    async (server) => {
      const source = makeSource(`${server.url}/`, { searchPath: 'custom/search' });
      await source.search(QUERY, DEFAULT_OPTIONS);
      assert.equal(requestAt(server).path, '/custom/search');
    },
  );
});

// ---------------------------------------------------------------------------
// target / scopeMap / project 继承
// ---------------------------------------------------------------------------

test('scopeMap 命中：target_uri 用映射根，命中条目 project 继承请求 project', async () => {
  await withServer(
    (_request, response) => sendJson(response, { status: 'ok', result: { memories: MEMORIES_SAMPLE } }),
    async (server) => {
      const source = makeSource(server.url, {
        targetUri: TARGET_URI,
        scopeMap: { mltrunk: SCOPED_TARGET },
      });
      const hits = await source.search(QUERY, { ...DEFAULT_OPTIONS, project: 'mltrunk' });
      assert.equal(hits.length, 2);
      assert.deepEqual(
        hits.map((hit) => hit.project),
        ['mltrunk', 'mltrunk'],
      );
      assert.equal(jsonBodyOf(requestAt(server)).target_uri, SCOPED_TARGET);
    },
  );
});

test('scopeMap 未命中回退 targetUri：不继承 project', async () => {
  await withServer(
    (_request, response) => sendJson(response, { status: 'ok', result: { memories: MEMORIES_SAMPLE } }),
    async (server) => {
      const source = makeSource(server.url, {
        targetUri: TARGET_URI,
        scopeMap: { mltrunk: SCOPED_TARGET },
      });
      const hits = await source.search(QUERY, { ...DEFAULT_OPTIONS, project: 'synaptex' });
      assert.equal(hits.length, 2);
      assert.equal(hits[0]?.project, undefined);
      assert.equal(jsonBodyOf(requestAt(server)).target_uri, TARGET_URI);
    },
  );
});

test('scopeMap 未命中且无 targetUri：返回 [] 且零请求', async () => {
  await withServer(
    (_request, response) => sendJson(response, EMPTY_RESULT),
    async (server) => {
      const source = new HttpMemorySource({
        id: 'ovmem',
        url: server.url,
        scopeMap: { mltrunk: SCOPED_TARGET },
      });
      assert.deepEqual(await source.search(QUERY, { ...DEFAULT_OPTIONS, project: 'unknown' }), []);
      assert.deepEqual(await source.search(QUERY, DEFAULT_OPTIONS), []);
      assert.equal(server.requests.length, 0, '无适用 target_uri 时不得发起请求');
    },
  );
});

// ---------------------------------------------------------------------------
// headers / apiKeyEnv
// ---------------------------------------------------------------------------

test('headers 合并 + apiKeyEnv 从 process.env 读取为 x-api-key（缺失则不发）', async () => {
  const apiKeyEnv = 'SYNAPTEX_TEST_MEMORY_API_KEY';
  const previous = process.env[apiKeyEnv];
  try {
    await withServer(
      (_request, response) => sendJson(response, EMPTY_RESULT),
      async (server) => {
        const source = makeSource(server.url, {
          headers: { 'x-custom': 'custom-value' },
          apiKeyEnv,
        });
        delete process.env[apiKeyEnv];
        await source.search(QUERY, DEFAULT_OPTIONS);
        const withoutKey = requestAt(server, 0);
        assert.equal(withoutKey.headers['x-api-key'], undefined, '环境变量缺失时不得带 x-api-key');
        assert.equal(withoutKey.headers['x-custom'], 'custom-value');

        process.env[apiKeyEnv] = 'secret-key-value';
        await source.search(QUERY, DEFAULT_OPTIONS);
        const withKey = requestAt(server, 1);
        assert.equal(withKey.headers['x-api-key'], 'secret-key-value');
        // 密钥只出现在 header，绝不能进 body。
        assert.equal(JSON.stringify(jsonBodyOf(withKey)).includes('secret-key-value'), false);
      },
    );
  } finally {
    if (previous === undefined) delete process.env[apiKeyEnv];
    else process.env[apiKeyEnv] = previous;
  }
});

// ---------------------------------------------------------------------------
// 超时（真实计时 + 真 abort）
// ---------------------------------------------------------------------------

test('timeoutMs=80 + server 延迟 400ms：reject 含 timeout，真实计时 <800ms 且请求被 abort', async () => {
  const handler: MockMemoryHandler = async (_request, response) => {
    await delay(400);
    sendJson(response, EMPTY_RESULT);
  };
  await withServer(handler, async (server) => {
    const source = makeSource(server.url);
    const started = Date.now();
    await assert.rejects(
      source.search(QUERY, { limit: 5, timeoutMs: 80 }),
      /timeout after 80ms \(ovmem\)/,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 50, `超时应真实计时（实际 ${elapsed}ms，不得早于 50ms）`);
    assert.ok(elapsed < 800, `超时必须在 server 的 400ms 延迟前返回（实际 ${elapsed}ms）`);
    // 真中止（不是仅放弃等待）：server 侧应在响应完成前看到连接关闭。
    await waitFor(() => requestAt(server).aborted, 1_000, 'mock server 观测到请求被 abort');
    assert.equal(requestAt(server).responded, false);
  });
});

test('server 关闭后请求失败 → 映射为源级错误（不抛出裸 TypeError）', async () => {
  const server = await startMockMemoryHttpServer();
  const source = makeSource(server.url);
  await server.close();
  await assert.rejects(source.search(QUERY, DEFAULT_OPTIONS), (error: unknown) => {
    assert.equal(error instanceof Error, true);
    assert.match((error as Error).message, /^memory tool ovmem 请求失败/);
    return true;
  });
});

// ---------------------------------------------------------------------------
// 错误映射：HTTP 500 / 非 JSON / 形状异常 / 凭据脱敏
// ---------------------------------------------------------------------------

test('URL 含 userinfo 凭据 → 源级错误只给稳定脱敏文案（不回显 secret/完整 URL）', async () => {
  const password = 's3cr3t-token';
  const username = 'alice';
  const source = new HttpMemorySource({
    id: 'ovmem',
    url: `http://${username}:${password}@127.0.0.1:1`,
    targetUri: TARGET_URI,
  });
  const started = Date.now();
  await assert.rejects(source.search(QUERY, DEFAULT_OPTIONS), (error: unknown) => {
    assert.equal(error instanceof Error, true);
    const message = (error as Error).message;
    assert.match(message, /^memory tool ovmem 请求失败: /);
    assert.equal(message.includes(password), false, '不得回显密码');
    assert.equal(message.includes(username), false, '不得回显用户名');
    assert.equal(message.includes('/api/v1/search/find'), false, '不得回显完整请求 URL');
    assert.match(message, /凭据|网络连接失败/, '应给稳定脱敏类别文案');
    return true;
  });
  assert.ok(Date.now() - started < 2_000, '凭据 URL 应在构造/请求阶段快速失败');
});

test('非法 URL → 源级稳定脱敏错误（不回显原始 URL）', async () => {
  const source = new HttpMemorySource({ id: 'ovmem', url: 'http://[bad', targetUri: TARGET_URI });
  await assert.rejects(source.search(QUERY, DEFAULT_OPTIONS), (error: unknown) => {
    const message = (error as Error).message;
    assert.match(message, /^memory tool ovmem 请求失败: URL 无效/);
    assert.equal(message.includes('http://[bad'), false, '不得回显原始 URL');
    return true;
  });
});

test('HTTP 错误响应体中的 URL 凭据被脱敏（保留半脱敏 origin，不含 path/secret）', async () => {
  const password = 's3cr3t-token';
  const username = 'alice';
  await withServer(
    (_request, response) =>
      sendRaw(
        response,
        `boom ${`http://${username}:${password}@127.0.0.1:1933`}/api/v1/search/find`,
        500,
      ),
    async (server) => {
      await assert.rejects(makeSource(server.url).search(QUERY, DEFAULT_OPTIONS), (error: unknown) => {
        const message = (error as Error).message;
        assert.match(message, /memory tool ovmem HTTP 500/);
        assert.equal(message.includes(password), false, '不得回显密码');
        assert.equal(message.includes(username), false, '不得回显用户名');
        assert.match(message, /http:\/\/\*\*\*@127\.0\.0\.1:1933/, '保留半脱敏 origin');
        assert.equal(message.includes('/api/v1/search/find'), false, '不得回显完整 URL 路径');
        return true;
      });
    },
  );
});

test('HTTP 500 → 源级错误，含状态码与截断 body', async () => {
  await withServer(
    (_request, response) => sendRaw(response, 'boom from memory server', 500),
    async (server) => {
      await assert.rejects(
        makeSource(server.url).search(QUERY, DEFAULT_OPTIONS),
        /memory tool ovmem HTTP 500: boom from memory server/,
      );
    },
  );
});

test('非 JSON 响应 → 源级错误', async () => {
  await withServer(
    (_request, response) => sendRaw(response, 'not-json-at-all'),
    async (server) => {
      await assert.rejects(
        makeSource(server.url).search(QUERY, DEFAULT_OPTIONS),
        /memory tool ovmem 返回非 JSON/,
      );
    },
  );
});

test('响应形状异常：缺 result / 顶层非对象 / status 非 ok → 源级错误', async () => {
  await withServer(
    (_request, response) => sendRaw(response, JSON.stringify({ status: 'ok' })),
    async (server) => {
      const source = makeSource(server.url);
      await assert.rejects(source.search(QUERY, DEFAULT_OPTIONS), /缺少 result/);

      server.setHandler((_request, response) => sendRaw(response, 'null'));
      await assert.rejects(source.search(QUERY, DEFAULT_OPTIONS), /顶层需为对象/);

      server.setHandler((_request, response) => sendJson(response, { status: 'error', result: {} }));
      await assert.rejects(source.search(QUERY, DEFAULT_OPTIONS), /status=error/);

      server.setHandler((_request, response) =>
        sendJson(response, { status: 'ok', result: { memories: 'not-an-array' } }),
      );
      await assert.rejects(source.search(QUERY, DEFAULT_OPTIONS), /result\.memories 需为数组/);
    },
  );
});

// ---------------------------------------------------------------------------
// 空结果 / 兼容形状
// ---------------------------------------------------------------------------

test('200 空结果是正常态：memories:[] 与无 memories/resources 都返回 []', async () => {
  await withServer(
    (_request, response) => sendJson(response, EMPTY_RESULT),
    async (server) => {
      const source = makeSource(server.url);
      assert.deepEqual(await source.search(QUERY, DEFAULT_OPTIONS), []);
      server.setHandler((_request, response) => sendJson(response, { status: 'ok', result: {} }));
      assert.deepEqual(await source.search(QUERY, DEFAULT_OPTIONS), []);
    },
  );
});

test('result 直接为数组时兼容按 memories 字段映射', async () => {
  await withServer(
    (_request, response) => sendJson(response, { status: 'ok', result: MEMORIES_SAMPLE }),
    async (server) => {
      const hits = await makeSource(server.url).search(QUERY, DEFAULT_OPTIONS);
      assert.equal(hits.length, 2);
      assert.equal(hits[0]?.entryId, MEMORY_URI);
      assert.equal(hits[0]?.title, 'm1.2_live_gate');
    },
  );
});

test('result.resources[] 兼容 KB 形状：content → snippet、uri basename → title', async () => {
  await withServer(
    (_request, response) =>
      sendJson(response, {
        status: 'ok',
        result: {
          resources: [
            { uri: 'viking://resources/mlbb/battle/doc.md', score: 0.5, content: '正文\n片段 内容' },
            { uri: 'viking://resources/mlbb/battle/empty.md', score: 0.25 },
          ],
        },
      }),
    async (server) => {
      const hits = await makeSource(server.url).search(QUERY, DEFAULT_OPTIONS);
      assert.deepEqual(hits, [
        {
          toolId: 'ovmem',
          entryId: 'viking://resources/mlbb/battle/doc.md',
          title: 'doc',
          snippet: '正文 片段 内容',
          score: 0.5,
        },
        {
          toolId: 'ovmem',
          entryId: 'viking://resources/mlbb/battle/empty.md',
          title: 'empty',
          snippet: '',
          score: 0.25,
        },
      ]);
    },
  );
});

// ---------------------------------------------------------------------------
// 过滤 / 截断 / 丢弃
// ---------------------------------------------------------------------------

test('scoreThreshold：请求体带 score_threshold 且低于阈值的条目被过滤', async () => {
  await withServer(
    (_request, response) =>
      sendJson(response, {
        status: 'ok',
        result: {
          memories: [
            { uri: MEMORY_URI, score: 0.9, abstract: '# high' },
            { uri: MEMORY_URI_2, score: 0.3, abstract: '# low' },
            { uri: 'viking://user/default/memories/preferences/exact.md', score: 0.5, abstract: '# exact' },
          ],
        },
      }),
    async (server) => {
      const source = makeSource(server.url, { scoreThreshold: 0.5 });
      const hits = await source.search(QUERY, DEFAULT_OPTIONS);
      assert.deepEqual(
        hits.map((hit) => hit.entryId),
        [MEMORY_URI, 'viking://user/default/memories/preferences/exact.md'],
        '低于阈值丢弃；等于阈值保留',
      );
      const body = jsonBodyOf(requestAt(server));
      assert.equal(body.score_threshold, 0.5);
      assert.equal(body.read_content, false);
    },
  );
});

test('snippet 截断：压缩空白后截到 snippetChars（无换行/连续空格）', async () => {
  const longAbstract = `# 长摘要\n\n  第一段   内容\n第二段\t内容  以及更多${'补充'.repeat(120)}`;
  await withServer(
    (_request, response) =>
      sendJson(response, { status: 'ok', result: { memories: [{ uri: MEMORY_URI, score: 0.6, abstract: longAbstract }] } }),
    async (server) => {
      const hits = await makeSource(server.url, { snippetChars: 40 }).search(QUERY, DEFAULT_OPTIONS);
      assert.equal(hits.length, 1);
      const snippet = hits[0]?.snippet ?? '';
      assert.equal(snippet.length, 40);
      assert.equal(/[\r\n\t]/.test(snippet), false, 'snippet 不得含换行/制表符');
      assert.equal(/\s{2,}/.test(snippet), false, 'snippet 不得含连续空白');
      assert.equal(snippet.startsWith('# 长摘要 第一段 内容 第二段 内容'), true);
    },
  );
});

test('title 上限 80 字符（长标题裁剪）', async () => {
  const heading = '超长标题'.repeat(30);
  await withServer(
    (_request, response) =>
      sendJson(response, { status: 'ok', result: { memories: [{ uri: MEMORY_URI, score: 0.6, abstract: `# ${heading}` }] } }),
    async (server) => {
      const hits = await makeSource(server.url).search(QUERY, DEFAULT_OPTIONS);
      assert.equal(hits[0]?.title.length, 80);
    },
  );
});

test('非法条目被丢弃：缺 uri / score 非有限数 / 非对象', async () => {
  await withServer(
    (_request, response) =>
      sendJson(response, {
        status: 'ok',
        result: {
          memories: [
            null,
            'not-an-object',
            { score: 0.5, abstract: '# 缺 uri' },
            { uri: '', score: 0.5 },
            { uri: 'viking://user/default/memories/x.md', score: null },
            { uri: 'viking://user/default/memories/y.md', score: '0.5' },
            { uri: 'viking://user/default/memories/valid.md', score: 0.11, abstract: '# valid' },
          ],
        },
      }),
    async (server) => {
      const hits = await makeSource(server.url).search(QUERY, DEFAULT_OPTIONS);
      assert.deepEqual(
        hits.map((hit) => hit.entryId),
        ['viking://user/default/memories/valid.md'],
      );
    },
  );
});

test('quota 截断返回条数（缺省不限）', async () => {
  await withServer(
    (_request, response) =>
      sendJson(response, {
        status: 'ok',
        result: {
          memories: [
            { uri: MEMORY_URI, score: 0.9, abstract: '# a' },
            { uri: MEMORY_URI_2, score: 0.8, abstract: '# b' },
          ],
        },
      }),
    async (server) => {
      const limited = await makeSource(server.url, { quota: 1 }).search(QUERY, DEFAULT_OPTIONS);
      assert.equal(limited.length, 1);
      assert.equal(limited[0]?.entryId, MEMORY_URI);
      const unlimited = await makeSource(server.url).search(QUERY, DEFAULT_OPTIONS);
      assert.equal(unlimited.length, 2);
    },
  );
});

// ---------------------------------------------------------------------------
// 接口契约：close 幂等 / get 仅预留
// ---------------------------------------------------------------------------

test('MemoryToolSource 契约：close 幂等，get 在 M1.3 仅接口预留（未实现）', async () => {
  await withServer(
    (_request, response) => sendJson(response, EMPTY_RESULT),
    async (server) => {
      const source: MemoryToolSource = makeSource(server.url);
      assert.equal(source.id, 'ovmem');
      assert.equal(source.get, undefined, 'M1.3 不实现 get（接口预留）');
      await source.close?.();
      await source.close?.();
    },
  );
});
