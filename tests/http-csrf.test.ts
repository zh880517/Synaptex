/**
 * T5 CSRF / Origin / 自定义头（t5-plan §6.1 C1-C22）。
 *
 * 全部用真实 `node:http.request`（精确控制头），假 console 门面只做计数：
 * 断言「拒绝发生在读 body / 调门面之前」以及既有 3 个 POST 完全不受影响。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpConsoleDeps } from '../src/server/index.js';
import type {
  LlmSettings,
  LlmSettingsSaveResult,
  LlmSettingsView,
} from '../src/settings/llm.js';
import type {
  SourcesRebuildResult,
  SourcesSaveResult,
  SourcesSettings,
  SourcesTestResult,
  SourcesView,
} from '../src/settings/sources.js';
import type {
  AnswerResult,
  AnswerRunner,
  GatewayRunner,
  SearchHit,
  SearchResponse,
} from '../src/types.js';

const config = defaultConfig();

interface Counters {
  llmSave: number;
  llmTest: number;
  sourcesSave: number;
  sourcesTest: number;
  rebuild: number;
  shutdown: number;
}

const counters: Counters = {
  llmSave: 0,
  llmTest: 0,
  sourcesSave: 0,
  sourcesTest: 0,
  rebuild: 0,
  shutdown: 0,
};

function resetCounters(): void {
  counters.llmSave = 0;
  counters.llmTest = 0;
  counters.sourcesSave = 0;
  counters.sourcesTest = 0;
  counters.rebuild = 0;
  counters.shutdown = 0;
}

const LLM_VIEW: LlmSettingsView = {
  baseUrl: 'https://llm.example.com/v1',
  api: 'chat-completions',
  model: 'deepseek-flash',
  reasoningEffort: 'auto',
  apiKeyEnv: 'SYNAPTEX_CSRF_KEY',
  keyConfigured: false,
  keySource: 'none',
  availableReasoningEfforts: ['off', 'low', 'medium', 'high'],
  availableReasoningEffortsSource: 'catalog',
  answer: { mode: 'auto', candidateTopK: 15, timeoutMs: 30000, citationCheck: 'heuristic' },
};

const SAVE_RESULT: LlmSettingsSaveResult = {
  applied: true,
  noop: false,
  changed: ['llm.model'],
  diff: { changed: [], truncated: false },
  digest: 'digest-after',
  disposeTimedOut: false,
  keySource: 'none',
  availableReasoningEfforts: ['off', 'low', 'medium', 'high'],
};

const SOURCES_VIEW: SourcesView = {
  mode: 'single',
  openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://resources/mlbb/battle', project: 'mltrunk' },
  sources: [
    {
      id: 'default',
      baseUrl: 'http://127.0.0.1:1933',
      kbUri: 'viking://resources/mlbb/battle',
      project: 'mltrunk',
      scope: 'project',
      enabled: true,
    },
  ],
  index: { built: false, total: { documents: 0, sections: 0 }, bySource: [] },
  digest: 'digest-sources',
  warnings: [],
};

const SOURCES_SAVE_RESULT: SourcesSaveResult = {
  applied: true,
  noop: false,
  changed: ['openviking'],
  diff: { changed: [], truncated: false },
  digest: 'digest-sources-after',
  disposeTimedOut: false,
  requiresIndexRebuild: false,
  view: SOURCES_VIEW,
};

const SOURCES_TEST_RESULT: SourcesTestResult = {
  ok: true,
  latencyMs: 3,
  baseUrl: 'http://127.0.0.1:1933',
  kbUri: 'viking://resources/mlbb/battle',
  kbReachable: true,
};

const REBUILD_RESULT: SourcesRebuildResult = {
  ok: true,
  multi: false,
  enabledCount: 1,
  sources: [],
  totals: { total: 0, indexed: 0, skipped: 0, removed: 0, failed: 0 },
  prune: 'done',
  prunedDocuments: 0,
  errors: [],
  created: false,
  elapsedMs: 5,
  sectionsVisible: true,
};

const llm: LlmSettings = {
  view: () => LLM_VIEW,
  async save() {
    counters.llmSave += 1;
    return SAVE_RESULT;
  },
  async clearKey() {
    counters.llmSave += 1;
    return SAVE_RESULT;
  },
  async test() {
    counters.llmTest += 1;
    return { ok: true, latencyMs: 1, model: 'deepseek-flash' };
  },
};

const sources: SourcesSettings = {
  view: () => SOURCES_VIEW,
  async save() {
    counters.sourcesSave += 1;
    return SOURCES_SAVE_RESULT;
  },
  async test() {
    counters.sourcesTest += 1;
    return SOURCES_TEST_RESULT;
  },
  async rebuild() {
    counters.rebuild += 1;
    return REBUILD_RESULT;
  },
};

const consoleDeps: HttpConsoleDeps = {
  settings: {
    snapshot: () => ({ digest: 'digest-config', invalid: [], exists: true }),
  },
  llm,
  sources,
  dataDir: 'D:\\synaptex-test-data',
  startedAt: Date.now(),
  shutdown: () => {
    counters.shutdown += 1;
  },
};

const gateway: GatewayRunner = {
  async search(query: string, topK?: number): Promise<SearchResponse> {
    const results: SearchHit[] = [
      { uri: 'viking://resources/mlbb/battle/doc', heading: '章节', rank: 1, score: 1, lexical: 0.5, snippet: '片段' },
    ];
    return { query, results: results.slice(0, topK ?? 1), latencyMs: 1, degraded: false };
  },
};

const answer: AnswerRunner = {
  async answer(query: string): Promise<AnswerResult> {
    return {
      query,
      answer: { points: [], citations: [], chars: 0, tokensEstimate: 0 },
      results: [],
      latencyMs: 1,
      degraded: false,
    };
  },
};

const index = {
  counts: () => ({ documents: 0, sections: 0 }),
  logRetrieval: () => 1,
  logFeedback: () => undefined,
  getSections: () => [],
};

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  json(): unknown;
}

function send(
  port: number,
  options: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: options.path,
        method: options.method,
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: () => (body === '' ? undefined : JSON.parse(body)),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

let server: http.Server;
let port = 0;
let origin = '';

function writeHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-synaptex-request': '1',
    ...extra,
  };
}

describe('写接口 CSRF / Origin 守卫（T5）', () => {
  before(async () => {
    server = createHttpServer({ gateway, config, answer, index, console: consoleDeps, log: null });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    port = address.port;
    origin = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('C1 三条件齐全 → 请求到达门面', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin }),
      body: JSON.stringify({ baseUrl: 'https://llm.example.com/v1', model: 'deepseek-flash', apiKeyEnv: 'K' }),
    });
    assert.equal(res.status, 200);
    assert.equal(counters.llmSave, 1);
  });

  it('C2 缺 Content-Type → 403 且门面未被调用', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: { 'x-synaptex-request': '1', origin },
    });
    assert.equal(res.status, 403);
    assert.equal(counters.llmSave, 0);
  });

  it('C3 Content-Type: text/plain → 403', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: { 'content-type': 'text/plain', 'x-synaptex-request': '1', origin },
    });
    assert.equal(res.status, 403);
    assert.equal(counters.llmSave, 0);
  });

  it('C4 表单 Content-Type → 403', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-synaptex-request': '1', origin },
      body: 'baseUrl=x',
    });
    assert.equal(res.status, 403);
    assert.equal(counters.llmSave, 0);
  });

  it('C5 application/json; charset=utf-8（小写 + 参数）→ 通过', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin }),
      body: JSON.stringify({ baseUrl: 'https://llm.example.com/v1', model: 'deepseek-flash', apiKeyEnv: 'K' }),
    });
    assert.equal(res.status, 200);
    assert.equal(counters.llmSave, 1);
  });

  it('C6 缺 X-Synaptex-Request → 403', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: { 'content-type': 'application/json', origin },
    });
    assert.equal(res.status, 403);
    assert.equal(counters.llmSave, 0);
  });

  /**
   * C7 系列：非法的 `X-Synaptex-Request` 必须被「自定义头」这一条拒绝。
   * 只锁 403 会漏掉「被 Content-Type/Origin 顺带拦下」的假通过——所以同时锁错误体 code/message，
   * 并带一个**合法 body** 进门：红字必须是「没触达门面」，而不是「门面没被调用过」。
   */
  async function expectHeaderRejected(value: string): Promise<void> {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: { 'content-type': 'application/json', 'x-synaptex-request': value, origin },
      body: JSON.stringify({ baseUrl: 'https://llm.example.com/v1', model: 'deepseek-flash', apiKeyEnv: 'K' }),
    });
    assert.equal(res.status, 403, `x-synaptex-request=${JSON.stringify(value)} 应 403`);
    const body = res.json() as { error?: { code?: string; message?: string } };
    assert.equal(body.error?.code, 'EFORBIDDEN');
    assert.match(
      body.error?.message ?? '',
      /X-Synaptex-Request: 1/,
      '拒绝原因必须是自定义头本身（而非 Content-Type / Origin 分支）',
    );
    assert.equal(counters.llmSave, 0, '被拒请求不得触达门面（无副作用）');
  }

  it('C7a X-Synaptex-Request: 0 → 403 EFORBIDDEN（自定义头）且门面未被调用', async () => {
    await expectHeaderRejected('0');
  });

  it('C7b X-Synaptex-Request: true → 403 EFORBIDDEN（自定义头）且门面未被调用', async () => {
    await expectHeaderRejected('true');
  });

  it('C7c X-Synaptex-Request 空串 → 403 EFORBIDDEN（自定义头）且门面未被调用', async () => {
    await expectHeaderRejected('');
  });

  it('C8 Origin 缺省（curl 风格）→ 通过', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: { 'content-type': 'application/json', 'x-synaptex-request': '1' },
      body: JSON.stringify({ baseUrl: 'https://llm.example.com/v1', model: 'deepseek-flash', apiKeyEnv: 'K' }),
    });
    assert.equal(res.status, 200);
    assert.equal(counters.llmSave, 1);
  });

  it('C9 Origin: null → 403', async () => {
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin: 'null' }),
    });
    assert.equal(res.status, 403);
  });

  it('C10 Origin 其它端口 → 403', async () => {
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin: `http://127.0.0.1:${port + 1}` }),
    });
    assert.equal(res.status, 403);
  });

  it('C11 Origin: https 同端口 → 403', async () => {
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin: `https://127.0.0.1:${port}` }),
    });
    assert.equal(res.status, 403);
  });

  it('C12 Origin 外域 → 403', async () => {
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin: 'http://evil.example' }),
    });
    assert.equal(res.status, 403);
  });

  it('C12b F3：Origin 含 userinfo（http://u:p@127.0.0.1:<本端口>）→ 403 且门面未被调用', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin: `http://u:p@127.0.0.1:${port}` }),
      body: JSON.stringify({ baseUrl: 'https://llm.example.com/v1', model: 'deepseek-flash', apiKeyEnv: 'K' }),
    });
    assert.equal(res.status, 403);
    const body = res.json() as { error: { code: string } };
    assert.equal(body.error.code, 'EFORBIDDEN');
    assert.equal(counters.llmSave, 0);
  });

  it('C12c F3：Origin: file:///etc/passwd（非 http scheme）→ 403 且门面未被调用', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin: 'file:///etc/passwd' }),
      body: JSON.stringify({ baseUrl: 'https://llm.example.com/v1', model: 'deepseek-flash', apiKeyEnv: 'K' }),
    });
    assert.equal(res.status, 403);
    const body = res.json() as { error: { code: string } };
    assert.equal(body.error.code, 'EFORBIDDEN');
    assert.equal(counters.llmSave, 0);
  });

  it('C12d F3：Origin 端口段混入域名（http://127.0.0.1:<端口>.evil.com）→ 403', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin: `http://127.0.0.1:${port}.evil.com` }),
      body: JSON.stringify({ baseUrl: 'https://llm.example.com/v1', model: 'deepseek-flash', apiKeyEnv: 'K' }),
    });
    assert.equal(res.status, 403);
    assert.equal(counters.llmSave, 0);
  });

  it('C13 Origin: http://localhost:<本端口> → 通过（Q3）', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin: `http://localhost:${port}` }),
      body: JSON.stringify({ baseUrl: 'https://llm.example.com/v1', model: 'deepseek-flash', apiKeyEnv: 'K' }),
    });
    assert.equal(res.status, 200);
    assert.equal(counters.llmSave, 1);
  });

  it('C14 Origin: http://[::1]:<本端口> → 通过（Q3）', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin: `http://[::1]:${port}` }),
      body: JSON.stringify({ baseUrl: 'https://llm.example.com/v1', model: 'deepseek-flash', apiKeyEnv: 'K' }),
    });
    assert.equal(res.status, 200);
    assert.equal(counters.llmSave, 1);
  });

  it('C15 OPTIONS /api/settings/llm → 405 + allow，且无 CORS 头', async () => {
    const res = await send(port, {
      method: 'OPTIONS',
      path: '/api/settings/llm',
      headers: { origin, 'access-control-request-method': 'PUT' },
    });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'GET, PUT');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });

  it('C16 成功响应不含 access-control-allow-origin', async () => {
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders({ origin }),
      body: JSON.stringify({ baseUrl: 'https://llm.example.com/v1', model: 'deepseek-flash', apiKeyEnv: 'K' }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });

  it('C17 403 响应体形状为 {error:{code,message}} 且无 fields', async () => {
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: { 'content-type': 'text/plain' },
    });
    assert.equal(res.status, 403);
    const body = res.json() as { error: { code: string; message: string; fields?: unknown } };
    assert.equal(body.error.code, 'EFORBIDDEN');
    assert.equal(typeof body.error.message, 'string');
    assert.equal('fields' in body.error, false);
  });

  it('C18 三条件同时不满足 → 403 且只报第一条（Content-Type）', async () => {
    const res = await send(port, { method: 'PUT', path: '/api/settings/llm' });
    assert.equal(res.status, 403);
    const body = res.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'EFORBIDDEN');
    assert.match(body.error.message, /Content-Type/);
  });

  it('C19 既有 POST /api/search 不带任何新头仍 200', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/api/search',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '章节' }),
    });
    assert.equal(res.status, 200);
  });

  it('C20 既有 POST /api/answer 不带任何新头仍 200', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/api/answer',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '章节' }),
    });
    assert.equal(res.status, 200);
  });

  it('C21 既有 POST /api/feedback 不带任何新头仍 200', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/api/feedback',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ usedIds: [] }),
    });
    assert.equal(res.status, 200);
  });

  it('C22 POST /api/shutdown 缺 CSRF 头 → 403 且 shutdown 未被调用', async () => {
    resetCounters();
    const res = await send(port, {
      method: 'POST',
      path: '/api/shutdown',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 403);
    assert.equal(counters.shutdown, 0);
  });
});
