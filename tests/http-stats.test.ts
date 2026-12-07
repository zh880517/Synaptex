/**
 * M1.4-T5b：`/api/stats` 只读统计 + 结构化访问日志。
 *
 * 全部真实行为：真实 `node:http` server（127.0.0.1:0）+ 真实 `IndexStore`（临时 index.db，
 * 经生产写路径 `logRetrieval`/`logFeedback` 落库，再用独立连接改固定 `created_at` 以断言时间窗口）。
 * 覆盖：全量统计（count/degraded/p50/p95/分组）、since 窗口（Unix ms 与 ISO）、空库、无索引零值、
 * 非法 since 400/方法 405、旧端点 JSON 逐字回归、结构化日志字段/截断/默认 stderr/可关闭。
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createHttpServer, type HttpLogEntry } from '../src/server/index.js';
import { IndexStore } from '../src/index/store.js';
import type { AnswerRunner, GatewayRunner, SearchContext } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

// ---------------------------------------------------------------------------
// 固定测试数据：5 条检索 + 3 条反馈；所有数字可预测。
// 延迟升序 10/20/30/40/50 → 全量 p50（最近秩 rank=ceil(0.5*5)=3）=30、p95（rank=5）=50；
// since=3000 后剩 30/40/50 → p50=40、p95=50。
// ---------------------------------------------------------------------------

interface SeedRetrieval {
  query: string;
  latencyMs: number;
  degraded: boolean;
  context?: SearchContext;
  createdAt: number;
}

interface SeedFeedback {
  queryId: number | null;
  usedIds: readonly string[];
  negative: boolean;
  createdAt: number;
}

const SEED_RETRIEVALS: SeedRetrieval[] = [
  { query: 'q1', latencyMs: 10, degraded: false, context: { project: 'p1', scopes: ['project'] }, createdAt: 1_000 },
  { query: 'q2', latencyMs: 20, degraded: true, context: { project: 'p1', scopes: ['project', 'global'] }, createdAt: 2_000 },
  { query: 'q3', latencyMs: 30, degraded: false, context: { project: 'p2', scopes: ['global'] }, createdAt: 3_000 },
  { query: 'q4', latencyMs: 40, degraded: true, createdAt: 4_000 },
  { query: 'q5', latencyMs: 50, degraded: false, context: { project: 'p2', scopes: ['project'] }, createdAt: 5_000 },
];

const SEED_FEEDBACK: SeedFeedback[] = [
  { queryId: 1, usedIds: ['viking://kb/A.md#h1'], negative: false, createdAt: 1_500 },
  { queryId: 2, usedIds: [], negative: true, createdAt: 2_500 },
  { queryId: null, usedIds: ['viking://kb/B.md#h1'], negative: false, createdAt: 4_500 },
];

/** 全量统计期望（byProject：count 降序 → project 升序，NULL 最后；byScopes 顺序归一化为 project→global，count 降序 → JSON 升序，NULL 最后）。 */
const STATS_ALL = {
  since: null,
  retrieval: {
    count: 5,
    degraded: 2,
    p50: 30,
    p95: 50,
    byProject: [
      { project: 'p1', count: 2 },
      { project: 'p2', count: 2 },
      { project: null, count: 1 },
    ],
    byScopes: [
      { scopes: ['project'], count: 2 },
      { scopes: ['global'], count: 1 },
      { scopes: ['project', 'global'], count: 1 },
      { scopes: null, count: 1 },
    ],
  },
  feedback: { count: 3, negative: 1, withQuery: 2 },
};

/** since=3000 期望：检索剩 q3/q4/q5；反馈只剩 createdAt=4500 的 f3（queryId=null）。 */
const STATS_SINCE_3000 = {
  since: 3_000,
  retrieval: {
    count: 3,
    degraded: 1,
    p50: 40,
    p95: 50,
    byProject: [
      { project: 'p2', count: 2 },
      { project: null, count: 1 },
    ],
    byScopes: [
      { scopes: ['global'], count: 1 },
      { scopes: ['project'], count: 1 },
      { scopes: null, count: 1 },
    ],
  },
  feedback: { count: 1, negative: 0, withQuery: 0 },
};

const EMPTY_STATS = {
  since: null,
  retrieval: { count: 0, degraded: 0, p50: null, p95: null, byProject: [], byScopes: [] },
  feedback: { count: 0, negative: 0, withQuery: 0 },
};

// ---------------------------------------------------------------------------
// fake gateway / answer（不访问网络）。
// ---------------------------------------------------------------------------

const fakeGateway: GatewayRunner = {
  async search(query: string, topK?: number): Promise<{
    query: string;
    results: Array<{
      uri: string;
      heading: string;
      rank: number;
      score: number;
      lexical: number;
      snippet: string;
    }>;
    latencyMs: number;
    degraded: boolean;
    error?: string;
  }> {
    if (query === '降级查询') return { query, results: [], latencyMs: 7, degraded: true, error: 'kb unavailable' };
    const limit = topK ?? 2;
    return {
      query,
      results: Array.from({ length: limit }, (_unused, index) => ({
        uri: `viking://resources/mlbb/battle/doc-${index + 1}`,
        heading: `章节 ${index + 1}`,
        rank: index + 1,
        score: 1 - index * 0.1,
        lexical: 0.5,
        snippet: `片段 ${index + 1}`,
      })),
      latencyMs: 3,
      degraded: false,
    };
  },
};

const fakeAnswer: AnswerRunner = {
  async answer(query, _topK, mode) {
    return {
      query,
      answer: {
        points: [],
        citations: ['viking://kb/A.md#h1', 'viking://kb/A.md#h2'],
        chars: 42,
        tokensEstimate: 10,
      },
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
      latencyMs: 5,
      degraded: false,
      ...(mode === undefined ? {} : { mode }),
    };
  },
};

// ---------------------------------------------------------------------------
// 真实 index.db 夹具（<repo>/.tmp/tests 下的 makeTempDir）。
// ---------------------------------------------------------------------------

interface SeededIndex {
  dir: string;
  file: string;
  store: IndexStore;
  retrievalIds: number[];
}

/** 用生产写路径写入 5 条检索 + 3 条反馈；关闭后用独立连接改固定 created_at，再重开供 HTTP 读。 */
function seedIndex(): SeededIndex {
  const dir = makeTempDir('synaptex-http-stats-');
  const file = path.join(dir, 'index.db');
  const writer = new IndexStore(file);
  let retrievalIds: number[] = [];
  try {
    retrievalIds = SEED_RETRIEVALS.map((row) =>
      writer.logRetrieval(row.query, '[]', row.latencyMs, row.degraded, row.context));
    for (const row of SEED_FEEDBACK) writer.logFeedback(row.queryId, row.usedIds, row.negative);
  } finally {
    writer.close();
  }
  const raw = new DatabaseSync(file);
  try {
    SEED_RETRIEVALS.forEach((row, index) => {
      raw.prepare('UPDATE retrieval_log SET created_at = ? WHERE id = ?')
        .run(row.createdAt, retrievalIds[index]!);
    });
    const feedbackIds = (raw.prepare('SELECT id FROM feedback ORDER BY id').all() as Array<{ id: number }>)
      .map((item) => Number(item.id));
    SEED_FEEDBACK.forEach((row, index) => {
      raw.prepare('UPDATE feedback SET created_at = ? WHERE id = ?')
        .run(row.createdAt, feedbackIds[index]!);
    });
  } finally {
    raw.close();
  }
  return { dir, file, store: new IndexStore(file), retrievalIds };
}

async function withSeeded(run: (seeded: SeededIndex) => Promise<void>): Promise<void> {
  const seeded = seedIndex();
  try {
    await run(seeded);
  } finally {
    seeded.store.close();
    cleanupTempDir(seeded.dir);
  }
}

function withEmptyStore(run: (dir: string, store: IndexStore) => Promise<void>): Promise<void> {
  const dir = makeTempDir('synaptex-http-stats-empty-');
  const store = new IndexStore(path.join(dir, 'index.db'));
  return (async () => {
    try {
      await run(dir, store);
    } finally {
      store.close();
      cleanupTempDir(dir);
    }
  })();
}

// ---------------------------------------------------------------------------
// 真实 HTTP server harness。
// ---------------------------------------------------------------------------

interface Harness {
  base: string;
  /** 注入的 log 通道收到的结构化日志（useDefaultLog 时为 []）。 */
  logs: HttpLogEntry[];
  close(): Promise<void>;
}

interface HarnessOptions {
  index?: IndexStore;
  /** false 时不提供 /api/answer（测 503 回归用；本文件默认提供）。 */
  withAnswer?: boolean;
  /** 显式 log 通道：`null` = 关闭；缺省注入捕获数组。 */
  log?: ((entry: HttpLogEntry) => void) | null;
  /** true = 不传 log，走缺省 console.error（stderr）通道。 */
  useDefaultLog?: boolean;
}

async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const logs: HttpLogEntry[] = [];
  const log = options.log === undefined
    ? (entry: HttpLogEntry): void => { logs.push(entry); }
    : options.log;
  const server = createHttpServer({
    gateway: fakeGateway,
    config: defaultConfig(),
    ...(options.index === undefined ? {} : { index: options.index }),
    ...(options.withAnswer === false ? {} : { answer: fakeAnswer }),
    ...(options.useDefaultLog === true ? {} : { log }),
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    logs,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function getStats(base: string, query = ''): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/stats${query}`);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** 打开独立只读连接数表行数（断言 /api/stats 无写入副作用）。 */
function countRows(file: string, table: 'retrieval_log' | 'feedback'): number {
  const db = new DatabaseSync(file);
  try {
    const row = db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
    return Number(row.n);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// 1) /api/stats 统计口径
// ---------------------------------------------------------------------------

test('GET /api/stats 返回全量统计（count/degraded/p50/p95/分组）且只读无写入', async () => {
  await withSeeded(async (seeded) => {
    const harness = await startHarness({ index: seeded.store });
    try {
      const first = await getStats(harness.base);
      assert.equal(first.status, 200);
      // 真实数值断言（不是只断言 200）：完整 JSON 形状 + 口径。
      assert.deepEqual(first.body, STATS_ALL);

      // 只读：重复请求结果逐字一致，retrieval_log/feedback 行数不变。
      const second = await getStats(harness.base);
      assert.deepEqual(second.body, STATS_ALL);
      assert.equal(countRows(seeded.file, 'retrieval_log'), SEED_RETRIEVALS.length);
      assert.equal(countRows(seeded.file, 'feedback'), SEED_FEEDBACK.length);
    } finally {
      await harness.close();
    }
  });
});

test('GET /api/stats?since 只统计窗口内记录（Unix ms 与 ISO 等价，含边界）', async () => {
  await withSeeded(async (seeded) => {
    const harness = await startHarness({ index: seeded.store });
    try {
      const numeric = await getStats(harness.base, '?since=3000');
      assert.equal(numeric.status, 200);
      // createdAt=3000 的记录被包含（created_at >= since），p50/p95 按剩余 30/40/50 重算。
      assert.deepEqual(numeric.body, STATS_SINCE_3000);

      const iso = await getStats(harness.base, '?since=1970-01-01T00:00:03.000Z');
      assert.equal(iso.status, 200);
      assert.deepEqual(iso.body, STATS_SINCE_3000);
    } finally {
      await harness.close();
    }
  });
});

test('GET /api/stats byScopes：scopes 顺序归一化（project→global），逆序/重复输入合并、非法归 null', async () => {
  // 独立夹具：绕开固定 5 条 seed，直接验证「同一组合的不同书写顺序/重复项」是否合并为一组。
  const dir = makeTempDir('synaptex-http-stats-scopes-');
  const file = path.join(dir, 'index.db');
  const writer = new IndexStore(file);
  try {
    // s1/s3 = ["project","global"]、s2 = 逆序 ["global","project"] → 归一化后同组 count=3。
    writer.logRetrieval('s1', '[]', 10, false, { project: 'p1', scopes: ['project', 'global'] });
    writer.logRetrieval('s2', '[]', 10, false, { project: 'p1', scopes: ['global', 'project'] });
    writer.logRetrieval('s3', '[]', 10, false, { project: 'p1', scopes: ['project', 'global'] });
    // s4 = 重复项 ["global","global"] → 去重为 ["global"]。
    writer.logRetrieval('s4', '[]', 10, false, { project: 'p1', scopes: ['global', 'global'] });
  } finally {
    writer.close();
  }
  const raw = new DatabaseSync(file);
  try {
    // s5 = 未知 scope 的非法 scopes_json → 仍归 null 组（不抛错）。
    raw.prepare(
      "INSERT INTO retrieval_log(query, results_json, latency_ms, degraded, created_at, project, scopes_json) VALUES('s5', '[]', 10, 0, 0, NULL, '[\"bogus\"]')",
    ).run();
  } finally {
    raw.close();
  }
  const store = new IndexStore(file);
  try {
    const harness = await startHarness({ index: store });
    try {
      const stats = await getStats(harness.base);
      assert.equal(stats.status, 200);
      // 逆序与正序合并为 {scopes:['project','global'],count:3}；不是分成两组。
      assert.deepEqual(stats.body, {
        since: null,
        retrieval: {
          count: 5,
          degraded: 0,
          p50: 10,
          p95: 10,
          byProject: [
            { project: 'p1', count: 4 },
            { project: null, count: 1 },
          ],
          byScopes: [
            { scopes: ['project', 'global'], count: 3 },
            { scopes: ['global'], count: 1 },
            { scopes: null, count: 1 },
          ],
        },
        feedback: { count: 0, negative: 0, withQuery: 0 },
      });
    } finally {
      await harness.close();
    }
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

test('GET /api/stats 空库返回稳定零值（p50/p95 为 null，分组为空数组）', async () => {
  await withEmptyStore(async (dir, store) => {
    const harness = await startHarness({ index: store });
    try {
      const stats = await getStats(harness.base);
      assert.equal(stats.status, 200);
      assert.deepEqual(stats.body, EMPTY_STATS);
      assert.equal(countRows(path.join(dir, 'index.db'), 'retrieval_log'), 0);
    } finally {
      await harness.close();
    }
  });
});

test('GET /api/stats 无索引服务返回同一稳定零值形状（不 503）', async () => {
  const harness = await startHarness();
  try {
    const stats = await getStats(harness.base);
    assert.equal(stats.status, 200);
    assert.deepEqual(stats.body, EMPTY_STATS);
  } finally {
    await harness.close();
  }
});

test('GET /api/stats 非法 since 返回 400、非 GET 返回 405（allow: GET）', async () => {
  const harness = await startHarness();
  try {
    for (const since of ['abc', '-1', '1.5', '', '2026-99-99T00:00:00Z']) {
      const response = await fetch(`${harness.base}/api/stats?since=${encodeURIComponent(since)}`);
      assert.equal(response.status, 400, `since=${JSON.stringify(since)}`);
      const body = (await response.json()) as { error: string };
      assert.equal(typeof body.error, 'string');
    }
    const post = await fetch(`${harness.base}/api/stats`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET');
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// 2) 旧端点 JSON 回归（逐字不变）
// ---------------------------------------------------------------------------

test('旧端点 JSON 回归：/health、/api/config、/api/index/status、/api/search、/api/feedback 形状不变', async () => {
  await withSeeded(async (seeded) => {
    const harness = await startHarness({ index: seeded.store });
    try {
      const config = defaultConfig();

      const health = await fetch(`${harness.base}/health`);
      assert.equal(health.status, 200);
      const healthBody = (await health.json()) as Record<string, unknown>;
      assert.deepEqual(Object.keys(healthBody).sort(), ['kbUri', 'project', 'serverTime', 'status']);
      assert.equal(healthBody.status, 'ok');
      assert.equal(healthBody.project, config.openviking.project);
      assert.equal(healthBody.kbUri, config.openviking.kbUri);
      assert.equal(Number.isNaN(Date.parse(healthBody.serverTime as string)), false);

      const configResponse = await fetch(`${harness.base}/api/config`);
      assert.deepEqual(await configResponse.json(), {
        openviking: {
          baseUrl: config.openviking.baseUrl,
          kbUri: config.openviking.kbUri,
          project: config.openviking.project,
        },
        gateway: { topK: config.gateway.topK },
      });

      // 夹具只写 retrieval_log/feedback，没有 documents/sections。
      const indexStatus = await fetch(`${harness.base}/api/index/status`);
      assert.deepEqual(await indexStatus.json(), { built: true, documents: 0, sections: 0 });

      const search = await postJson(`${harness.base}/api/search`, {
        query: '回归查询',
        project: 'p1',
        scopes: ['project'],
      });
      assert.equal(search.status, 200);
      const searchBody = (await search.json()) as Record<string, unknown>;
      // 旧单 source 响应形状：仅新增既有的 queryId（索引存在时 M1.x 行为），无 partial/sources/federation/toolRefs。
      assert.deepEqual(Object.keys(searchBody).sort(), ['degraded', 'latencyMs', 'query', 'queryId', 'results']);
      assert.equal(typeof searchBody.queryId, 'number');
      const results = searchBody.results as Array<Record<string, unknown>>;
      assert.equal(results.length, 2);
      assert.deepEqual(Object.keys(results[0]!).sort(), ['heading', 'lexical', 'rank', 'score', 'snippet', 'uri']);

      const feedback = await postJson(`${harness.base}/api/feedback`, {
        queryId: searchBody.queryId,
        usedIds: ['viking://resources/mlbb/battle/doc-1'],
        negative: false,
      });
      assert.equal(feedback.status, 200);
      assert.deepEqual(await feedback.json(), { ok: true });

      // 检索日志 id 会被 /api/feedback 真实引用（feedback 行非空）。
      assert.equal(countRows(seeded.file, 'feedback'), SEED_FEEDBACK.length + 1);
    } finally {
      await harness.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3) 结构化访问日志
// ---------------------------------------------------------------------------

test('结构化日志：/api/search 每条一条稳定 JSON（project/scopes/degraded/partial/latencyMs/resultCount/toolRefs）', async () => {
  await withSeeded(async (seeded) => {
    const harness = await startHarness({ index: seeded.store });
    try {
      const offset = harness.logs.length;
      const response = await postJson(`${harness.base}/api/search`, {
        query: '技能施法主链路',
        project: ' p1 ',
        scopes: ['global', 'global'],
      });
      assert.equal(response.status, 200);
      assert.equal(harness.logs.length, offset + 1);
      const entry = harness.logs[offset]!;
      assert.deepEqual(entry, {
        event: 'search',
        query: '技能施法主链路',
        queryChars: '技能施法主链路'.length,
        project: 'p1',
        scopes: ['global'],
        degraded: false,
        partial: false,
        latencyMs: 3,
        resultCount: 2,
        toolRefs: 0,
      });
      // 字段顺序固定（采集侧按 event 解析不受影响），且单行 JSON 可往返解析。
      assert.deepEqual(Object.keys(entry), [
        'event', 'query', 'queryChars', 'project', 'scopes',
        'degraded', 'partial', 'latencyMs', 'resultCount', 'toolRefs',
      ]);
      assert.deepEqual(JSON.parse(JSON.stringify(entry)), entry);

      // 降级检索也落一条：degraded=true、resultCount=0。
      const degradedOffset = harness.logs.length;
      const degraded = await postJson(`${harness.base}/api/search`, { query: '降级查询' });
      assert.equal(degraded.status, 200);
      const degradedEntry = harness.logs[degradedOffset]!;
      assert.equal(degradedEntry.event, 'search');
      assert.equal(degradedEntry.degraded, true);
      assert.equal(degradedEntry.resultCount, 0);
      assert.equal(degradedEntry.partial, false);
    } finally {
      await harness.close();
    }
  });
});

test('结构化日志：/api/answer 一条稳定 JSON（mode/答案规模/弃权原因）', async () => {
  await withSeeded(async (seeded) => {
    const harness = await startHarness({ index: seeded.store });
    try {
      const offset = harness.logs.length;
      const response = await postJson(`${harness.base}/api/answer`, { query: '答案测试', mode: 'fast' });
      assert.equal(response.status, 200);
      assert.equal(harness.logs.length, offset + 1);
      const entry = harness.logs[offset]!;
      assert.deepEqual(entry, {
        event: 'answer',
        query: '答案测试',
        queryChars: '答案测试'.length,
        project: null,
        scopes: null,
        mode: 'fast',
        degraded: false,
        latencyMs: 5,
        resultCount: 1,
        answerChars: 42,
        citations: 2,
        abstain: null,
      });
      assert.deepEqual(Object.keys(entry), [
        'event', 'query', 'queryChars', 'project', 'scopes', 'mode',
        'degraded', 'latencyMs', 'resultCount', 'answerChars', 'citations', 'abstain',
      ]);
    } finally {
      await harness.close();
    }
  });
});

test('结构化日志：query 截断到 120 字符、queryChars 记录原始长度，不影响响应', async () => {
  await withSeeded(async (seeded) => {
    const harness = await startHarness({ index: seeded.store });
    try {
      const longQuery = '长查询'.repeat(100); // 300 字符
      const offset = harness.logs.length;
      const response = await postJson(`${harness.base}/api/search`, { query: longQuery });
      assert.equal(response.status, 200);
      const body = (await response.json()) as { query: string };
      // 响应原样返回完整 query（日志截断不影响业务）。
      assert.equal(body.query, longQuery);

      const entry = harness.logs[offset]!;
      assert.equal(entry.event, 'search');
      assert.equal(entry.queryChars, 300);
      assert.equal(entry.query.length, 120);
      assert.equal(entry.query, longQuery.slice(0, 120));
    } finally {
      await harness.close();
    }
  });
});

test('结构化日志：缺省写 stderr 单行 JSON（不写 stdout），log 注入通道收到同一形状', async () => {
  await withSeeded(async (seeded) => {
    const harness = await startHarness({ index: seeded.store, useDefaultLog: true });
    const stderrLines: string[] = [];
    const stdoutLines: string[] = [];
    const originalError = console.error;
    const originalLog = console.log;
    console.error = (...args: unknown[]): void => { stderrLines.push(args.map(String).join(' ')); };
    console.log = (...args: unknown[]): void => { stdoutLines.push(args.map(String).join(' ')); };
    try {
      const response = await postJson(`${harness.base}/api/search`, { query: '默认日志' });
      assert.equal(response.status, 200);
    } finally {
      console.error = originalError;
      console.log = originalLog;
      await harness.close();
    }
    assert.equal(stderrLines.length, 1);
    assert.equal(stdoutLines.length, 0);
    const parsed = JSON.parse(stderrLines[0]!) as HttpLogEntry;
    assert.equal(parsed.event, 'search');
    assert.equal(parsed.query, '默认日志');
    assert.equal(parsed.queryChars, '默认日志'.length);
    assert.equal(parsed.degraded, false);
    assert.equal(parsed.resultCount, 2);
  });
});

test('结构化日志：log:null 关闭（请求仍成功且不写 stderr）', async () => {
  await withSeeded(async (seeded) => {
    const harness = await startHarness({ index: seeded.store, log: null });
    const stderrLines: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]): void => { stderrLines.push(args.map(String).join(' ')); };
    try {
      const response = await postJson(`${harness.base}/api/search`, { query: '关闭日志' });
      assert.equal(response.status, 200);
      assert.equal(harness.logs.length, 0);
    } finally {
      console.error = originalError;
      await harness.close();
    }
    assert.deepEqual(stderrLines, []);
  });
});
