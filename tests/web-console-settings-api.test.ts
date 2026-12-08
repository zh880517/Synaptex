/**
 * T5 设置 / 索引 API 契约（t5-plan §6.1 S1-S24）。
 *
 * 全部用 `createHttpServer` + 假 console 门面：精确控制返回值与异常，断言
 * 「路由层只做契约转换、错误映射逐行符合 §2.4、门面没被误调用」。
 * 真实落盘/热应用在 `web-console-service.test.ts`（真实 startService）。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpConsoleDeps } from '../src/server/index.js';
import { SettingsError, withRecoveryState } from '../src/settings/errors.js';
import { SecretStoreError } from '../src/settings/llm-secret-store.js';
import type {
  LlmSettings,
  LlmSettingsSaveResult,
  LlmSettingsView,
} from '../src/settings/llm.js';
import type { LlmTestResult } from '../src/settings/llm-test.js';
import { SourcesRebuildError } from '../src/settings/sources.js';
import type {
  SourcesRebuildResult,
  SourcesSaveResult,
  SourcesSettings,
  SourcesTestResult,
  SourcesView,
} from '../src/settings/sources.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';
import { WORKSPACE_ROOT } from './helpers/tmp.js';
import { readFileSync } from 'node:fs';

const config = defaultConfig();
const DATA_DIR = path.join(WORKSPACE_ROOT, '.tmp', 'tests', 't5-fake-data');

const LLM_VIEW: LlmSettingsView = {
  baseUrl: 'https://llm.example.com/v1',
  api: 'chat-completions',
  model: 'deepseek-flash',
  reasoningEffort: 'medium',
  apiKeyEnv: 'SYNAPTEX_T5_ENV',
  keyConfigured: true,
  keySource: 'dpapi',
  availableReasoningEfforts: ['off', 'low', 'medium', 'high'],
  availableReasoningEffortsSource: 'catalog',
  answer: { mode: 'auto', candidateTopK: 15, timeoutMs: 30000, citationCheck: 'heuristic' },
};

const SAVE_RESULT: LlmSettingsSaveResult = {
  applied: true,
  noop: false,
  changed: ['llm.model'],
  diff: { changed: [], truncated: false },
  digest: 'digest-next',
  disposeTimedOut: false,
  keySource: 'dpapi',
  availableReasoningEfforts: ['off', 'low', 'medium', 'high'],
};

const SOURCES_VIEW: SourcesView = {
  mode: 'multi',
  openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://resources/mlbb/battle', project: 'mltrunk' },
  sources: [
    {
      id: 'a',
      baseUrl: 'http://127.0.0.1:1933',
      kbUri: 'viking://resources/a',
      project: 'proj-a',
      scope: 'project',
      enabled: true,
    },
    {
      id: 'b',
      baseUrl: 'http://127.0.0.1:1934',
      kbUri: 'viking://resources/b',
      project: 'proj-b',
      scope: 'global',
      enabled: false,
    },
  ],
  defaultProject: 'proj-a',
  index: {
    built: true,
    total: { documents: 12, sections: 34 },
    bySource: [
      { id: 'a', enabled: true, configured: true, indexed: true, documents: 12, sections: 34 },
      { id: 'old', enabled: false, configured: false, indexed: true, documents: 1, sections: 2 },
    ],
  },
  digest: 'digest-sources',
  warnings: ['多源模式已启用：openviking.* 仅作兼容保留，不参与检索'],
};

const SOURCES_SAVE_RESULT: SourcesSaveResult = {
  applied: true,
  noop: false,
  changed: ['sources'],
  diff: { changed: [], truncated: false },
  digest: 'digest-sources-next',
  disposeTimedOut: false,
  requiresIndexRebuild: true,
  view: SOURCES_VIEW,
};

const SOURCES_TEST_RESULT: SourcesTestResult = {
  ok: true,
  latencyMs: 7,
  baseUrl: 'http://127.0.0.1:1933',
  kbUri: 'viking://resources/a',
  kbReachable: true,
};

const REBUILD_RESULT: SourcesRebuildResult = {
  ok: true,
  multi: true,
  enabledCount: 1,
  sources: [
    {
      id: 'a',
      total: 3,
      indexed: 2,
      skipped: 1,
      removed: 0,
      failed: [],
      documents: 2,
      sections: 5,
    },
  ],
  totals: { total: 3, indexed: 2, skipped: 1, removed: 0, failed: 0 },
  prune: 'done',
  prunedDocuments: 0,
  errors: [],
  created: false,
  elapsedMs: 42,
  sectionsVisible: true,
};

interface Records {
  llmSave: unknown[];
  llmTest: unknown[];
  sourcesSave: unknown[];
  sourcesTest: unknown[];
  rebuild: unknown[];
}

const records: Records = { llmSave: [], llmTest: [], sourcesSave: [], sourcesTest: [], rebuild: [] };

/** `deps.log` 收到的诊断行（F5/F6 断言用）。 */
const logs: string[] = [];

function resetRecords(): void {
  records.llmSave = [];
  records.llmTest = [];
  records.sourcesSave = [];
  records.sourcesTest = [];
  records.rebuild = [];
}

/** 可逐个用例替换的门面实现（node:test 默认串行执行，变更安全）。 */
let llmSaveImpl: (input: unknown) => Promise<LlmSettingsSaveResult> = async () => SAVE_RESULT;
let llmTestImpl: (input: unknown) => Promise<LlmTestResult> = async () => ({
  ok: true,
  latencyMs: 1,
  model: 'deepseek-flash',
});
let sourcesSaveImpl: (input: unknown) => Promise<SourcesSaveResult> = async () => SOURCES_SAVE_RESULT;
let sourcesTestImpl: (input: unknown) => Promise<SourcesTestResult> = async () => SOURCES_TEST_RESULT;
let rebuildImpl: (input: unknown) => Promise<SourcesRebuildResult> = async () => REBUILD_RESULT;

const llm: LlmSettings = {
  view: () => LLM_VIEW,
  async save(input) {
    records.llmSave.push(input);
    return llmSaveImpl(input);
  },
  async clearKey() {
    return SAVE_RESULT;
  },
  async test(input) {
    records.llmTest.push(input);
    return llmTestImpl(input);
  },
};

const sources: SourcesSettings = {
  view: () => SOURCES_VIEW,
  async save(input) {
    records.sourcesSave.push(input);
    return sourcesSaveImpl(input);
  },
  async test(input) {
    records.sourcesTest.push(input);
    return sourcesTestImpl(input);
  },
  async rebuild(input) {
    records.rebuild.push(input);
    return rebuildImpl(input);
  },
};

function makeDeps(options: { shutdown?: boolean } = {}): HttpConsoleDeps {
  return {
    settings: {
      snapshot: () => ({ digest: 'digest-config', invalid: [], exists: true }),
    },
    llm,
    sources,
    dataDir: DATA_DIR,
    startedAt: Date.now() - 5000,
    log: (line) => {
      logs.push(line);
    },
    ...(options.shutdown === false ? {} : { shutdown: () => undefined }),
  };
}

const gateway: GatewayRunner = {
  async search(query: string): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

const index = {
  counts: () => ({ documents: 0, sections: 0 }),
  logRetrieval: () => 1,
  logFeedback: () => undefined,
  getSections: () => [],
  retrievalStats: () => ({ count: 4, degraded: 1, p50: 12, p95: 30, byProject: [], byScopes: [] }),
  feedbackCounts: () => ({ count: 2, negative: 1, withQuery: 2 }),
};

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  json(): any;
}

function send(
  port: number,
  options: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: options.path, method: options.method, headers: options.headers ?? {} },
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

function writeHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'content-type': 'application/json', 'x-synaptex-request': '1', ...extra };
}

const servers: http.Server[] = [];

async function listen(server: http.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

let port = 0;
let portNoConsole = 0;
let portNoShutdown = 0;

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function getRequest(pathname: string, headers: Record<string, string> = {}): Promise<RawResponse> {
  return send(port, { method: 'GET', path: pathname, headers });
}

describe('设置 / 索引 API 契约（T5）', () => {
  before(async () => {
    port = await listen(
      createHttpServer({ gateway, config, index, console: makeDeps() }),
    );
    portNoConsole = await listen(createHttpServer({ gateway, config }));
    portNoShutdown = await listen(
      createHttpServer({ gateway, config, console: makeDeps({ shutdown: false }) }),
    );
  });

  after(async () => {
    for (const server of servers) {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    }
  });

  beforeEach(() => {
    resetRecords();
    logs.length = 0;
    llmSaveImpl = async () => SAVE_RESULT;
    llmTestImpl = async () => ({ ok: true, latencyMs: 1, model: 'deepseek-flash' });
    sourcesSaveImpl = async () => SOURCES_SAVE_RESULT;
    sourcesTestImpl = async () => SOURCES_TEST_RESULT;
    rebuildImpl = async () => REBUILD_RESULT;
  });

  it('S1 无 console 依赖：GET/PUT /api/settings/llm → 503 EUNAVAILABLE', async () => {
    const get = await send(portNoConsole, { method: 'GET', path: '/api/settings/llm' });
    assert.equal(get.status, 503);
    assert.equal(get.json().error.code, 'EUNAVAILABLE');
    const put = await send(portNoConsole, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders(),
      body: '{}',
    });
    assert.equal(put.status, 503);
    assert.equal(put.json().error.code, 'EUNAVAILABLE');
  });

  it('S2 无 console 依赖：GET /api/settings/sources → 503；overview 同样 503', async () => {
    const res = await send(portNoConsole, { method: 'GET', path: '/api/settings/sources' });
    assert.equal(res.status, 503);
    assert.equal(res.json().error.code, 'EUNAVAILABLE');
    const overview = await send(portNoConsole, { method: 'GET', path: '/api/settings/overview' });
    assert.equal(overview.status, 503);
  });

  it('S3 GET /api/settings/llm 原样透传视图且不含密钥字面量', async () => {
    const res = await send(port, { method: 'GET', path: '/api/settings/llm' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), LLM_VIEW);
    assert.equal(res.body.includes('sk-'), false);
    assert.equal(res.body.includes('apiKey"'), false);
  });

  it('S4 PUT /api/settings/llm 把 body 精确传给门面（无 expectedDigest 时不传该键）', async () => {
    const body = { baseUrl: 'https://x/v1', model: 'deepseek-flash', apiKeyEnv: 'E', reasoningEffort: 'low' };
    const res = await send(port, { method: 'PUT', path: '/api/settings/llm', headers: writeHeaders(), body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    assert.deepEqual(records.llmSave[0], body);
    assert.deepEqual(Object.keys(records.llmSave[0] as object).sort(), ['apiKeyEnv', 'baseUrl', 'model', 'reasoningEffort']);
  });

  it('S5 PUT 未知字段 → 400 EINVALID + fields，门面未被调用', async () => {
    const res = await send(port, {
      method: 'PUT',
      path: '/api/settings/llm',
      headers: writeHeaders(),
      body: JSON.stringify({ baseUrl: 'x', model: 'm', apiKeyEnv: 'E', nope: 1 }),
    });
    assert.equal(res.status, 400);
    const body = res.json() as { error: { code: string; fields: Array<{ path: string }> } };
    assert.equal(body.error.code, 'EINVALID');
    assert.equal(body.error.fields[0]?.path, 'nope');
    assert.equal(records.llmSave.length, 0);
  });

  it('S6 PUT body 为数组 / 字符串 → 400', async () => {
    for (const raw of ['[]', '"x"', 'null']) {
      const res = await send(port, {
        method: 'PUT',
        path: '/api/settings/llm',
        headers: writeHeaders(),
        body: raw,
      });
      assert.equal(res.status, 400, `body=${raw}`);
      assert.equal((res.json() as { error: { code: string } }).error.code, 'EINVALID');
    }
  });

  it('S7 门面抛 SettingsError EINVALID（带 fields）→ 400 + fields 透传', async () => {
    llmSaveImpl = async () => {
      throw new SettingsError('配置保存失败：档位非法', {
        code: 'EINVALID',
        fields: [{ path: 'llm.reasoningEffort', message: '可选档位：off/low/medium/high' }],
      });
    };
    const res = await send(port, { method: 'PUT', path: '/api/settings/llm', headers: writeHeaders(), body: '{}' });
    assert.equal(res.status, 400);
    const body = res.json() as { error: { code: string; fields: unknown[] } };
    assert.equal(body.error.code, 'EINVALID');
    assert.deepEqual(body.error.fields, [{ path: 'llm.reasoningEffort', message: '可选档位：off/low/medium/high' }]);
  });

  it('S8 ECONFLICT → 409 + code', async () => {
    llmSaveImpl = async () => {
      throw new SettingsError('配置已被修改', { code: 'ECONFLICT' });
    };
    const res = await send(port, { method: 'PUT', path: '/api/settings/llm', headers: writeHeaders(), body: '{}' });
    assert.equal(res.status, 409);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'ECONFLICT');
  });

  it('S9 EBUILD/EWRITE/EBACKUP/EAPPLY → 500 同名 code 且 message 保留', async () => {
    for (const code of ['EBUILD', 'EWRITE', 'EBACKUP', 'EAPPLY'] as const) {
      llmSaveImpl = async () => {
        throw new SettingsError(`保存失败(rolledBack=true, ${code})`, { code });
      };
      const res = await send(port, { method: 'PUT', path: '/api/settings/llm', headers: writeHeaders(), body: '{}' });
      assert.equal(res.status, 500, code);
      const body = res.json() as { error: { code: string; message: string } };
      assert.equal(body.error.code, code);
      assert.match(body.error.message, /rolledBack=true/);
    }
  });

  it('S9b D4：SettingsError{EBUILD} 的 cause 链含 SecretStoreError{ENOTSUP} → 503 EUNAVAILABLE', async () => {
    llmSaveImpl = async () => {
      throw new SettingsError('配置保存失败：写入密钥失败', {
        code: 'EBUILD',
        cause: new SecretStoreError('DPAPI 不可用', { code: 'ENOTSUP' }),
      });
    };
    const res = await send(port, { method: 'PUT', path: '/api/settings/llm', headers: writeHeaders(), body: '{}' });
    assert.equal(res.status, 503);
    const body = res.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'EUNAVAILABLE');
    assert.equal(body.error.message, '安全密钥存储不可用（当前环境不支持 DPAPI）');
  });

  it('S9c D4：直接抛 SecretStoreError{ENOTSUP} → 503（假门面/未来门面直抛）', async () => {
    llmSaveImpl = async () => {
      throw new SecretStoreError('明文密钥不可用', { code: 'ENOTSUP' });
    };
    const res = await send(port, { method: 'PUT', path: '/api/settings/llm', headers: writeHeaders(), body: '{}' });
    assert.equal(res.status, 503);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EUNAVAILABLE');
  });

  it('S9d D4：SecretStoreError{EDPAPI} 包在 EBUILD 里 → 仍 500 EBUILD（不误伤）', async () => {
    llmSaveImpl = async () => {
      throw new SettingsError('配置保存失败：DPAPI 处理失败', {
        code: 'EBUILD',
        cause: new SecretStoreError('DPAPI 失败', { code: 'EDPAPI' }),
      });
    };
    const res = await send(port, { method: 'PUT', path: '/api/settings/llm', headers: writeHeaders(), body: '{}' });
    assert.equal(res.status, 500);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EBUILD');
  });

  it('S9e D4：withRecoveryState 再包一层（cause 深度 3）仍识别 ENOTSUP → 503', async () => {
    llmSaveImpl = async () => {
      const inner = new SettingsError('配置保存失败：密钥不可用', {
        code: 'EBUILD',
        cause: new SecretStoreError('DPAPI 不可用', { code: 'ENOTSUP' }),
      });
      throw withRecoveryState(inner, { rolledBack: true, messageSuffix: '（已回滚）' });
    };
    const res = await send(port, { method: 'PUT', path: '/api/settings/llm', headers: writeHeaders(), body: '{}' });
    assert.equal(res.status, 503);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EUNAVAILABLE');
  });

  it('S10 门面抛普通 Error → 500 EINTERNAL 且不回显原文', async () => {
    llmSaveImpl = async () => {
      throw new Error('boom /secret/path');
    };
    const res = await send(port, { method: 'PUT', path: '/api/settings/llm', headers: writeHeaders(), body: '{}' });
    assert.equal(res.status, 500);
    const body = res.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'EINTERNAL');
    assert.equal(body.error.message, 'internal server error');
    assert.equal(res.body.includes('boom'), false);
  });

  it('S11 POST /api/settings/llm/test 空体 → 200 + LlmTestResult（ok:false 也是 200）', async () => {
    const ok = await send(port, { method: 'POST', path: '/api/settings/llm/test', headers: writeHeaders(), body: '{}' });
    assert.equal(ok.status, 200);
    assert.equal((ok.json() as { ok: boolean }).ok, true);
    llmTestImpl = async () => ({ ok: false, latencyMs: 10, model: 'deepseek-flash', detail: '鉴权失败' });
    const failed = await send(port, { method: 'POST', path: '/api/settings/llm/test', headers: writeHeaders(), body: '{}' });
    assert.equal(failed.status, 200);
    assert.equal((failed.json() as { ok: boolean }).ok, false);
  });

  it('S11b D5：test 未知字段（foo/answer/clearKey/expectedDigest）→ 400 且门面未被调用', async () => {
    const payloads: Array<[string, unknown]> = [
      ['foo', 1],
      ['answer', {}],
      ['clearKey', true],
      ['expectedDigest', 'x'],
    ];
    for (const [key, value] of payloads) {
      const res = await send(port, {
        method: 'POST',
        path: '/api/settings/llm/test',
        headers: writeHeaders(),
        body: JSON.stringify({ [key]: value }),
      });
      assert.equal(res.status, 400, key);
      const body = res.json() as { error: { code: string; fields: Array<{ path: string }> } };
      assert.equal(body.error.code, 'EINVALID');
      assert.equal(body.error.fields[0]?.path, key);
    }
    assert.equal(records.llmTest.length, 0);
  });

  it('S11c D5：test 合法 5 键原样透传（baseUrl/model/apiKeyEnv/reasoningEffort/apiKey）', async () => {
    const body = {
      baseUrl: 'https://llm.example.com/v1',
      model: 'deepseek-flash',
      apiKeyEnv: 'SYNAPTEX_T5_ENV',
      reasoningEffort: 'low',
      apiKey: 'sk-test-record',
    };
    const res = await send(port, {
      method: 'POST',
      path: '/api/settings/llm/test',
      headers: writeHeaders(),
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(records.llmTest[0], body);
  });

  it('S12 test 传 apiKey → 门面收到且 save 未被调用', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/api/settings/llm/test',
      headers: writeHeaders(),
      body: JSON.stringify({ apiKey: 'sk-test-record', model: 'deepseek-flash' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(records.llmTest[0], { apiKey: 'sk-test-record', model: 'deepseek-flash' });
    assert.equal(records.llmSave.length, 0);
  });

  it('S13 GET /api/settings/sources 透传 SourcesView（digest/warnings/index.bySource）', async () => {
    const res = await send(port, { method: 'GET', path: '/api/settings/sources' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), SOURCES_VIEW);
  });

  it('S14 PUT /api/settings/sources 透传整段语义（sources 数组原样）', async () => {
    const body = {
      mode: 'multi',
      sources: [{ id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://resources/a', project: 'p' }],
      defaultProject: 'p',
      expectedDigest: 'digest-sources',
    };
    const res = await send(port, { method: 'PUT', path: '/api/settings/sources', headers: writeHeaders(), body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    assert.deepEqual(records.sourcesSave[0], body);
    assert.equal((res.json() as { requiresIndexRebuild: boolean }).requiresIndexRebuild, true);
  });

  it('S15 sources/test 的 {sourceId} 与 {source} 两形态都透传', async () => {
    const byId = await send(port, {
      method: 'POST',
      path: '/api/settings/sources/test',
      headers: writeHeaders(),
      body: JSON.stringify({ sourceId: 'a' }),
    });
    assert.equal(byId.status, 200);
    const byValue = await send(port, {
      method: 'POST',
      path: '/api/settings/sources/test',
      headers: writeHeaders(),
      body: JSON.stringify({ source: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://resources/a' }, timeoutMs: 500 }),
    });
    assert.equal(byValue.status, 200);
    assert.deepEqual(records.sourcesTest[0], { sourceId: 'a' });
    assert.deepEqual(records.sourcesTest[1], {
      source: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://resources/a' },
      timeoutMs: 500,
    });
  });

  it('S16a rebuild 无体 → 门面收到 {sourceId: undefined}', async () => {
    const res = await send(port, { method: 'POST', path: '/api/index/rebuild', headers: writeHeaders() });
    assert.equal(res.status, 200);
    const recorded = records.rebuild[0] as { sourceId?: string };
    assert.deepEqual(recorded, { sourceId: undefined });
    assert.deepEqual(Object.keys(recorded), ['sourceId']);
  });

  it('S16b rebuild 带 {sourceId} → 透传', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/api/index/rebuild',
      headers: writeHeaders(),
      body: JSON.stringify({ sourceId: 'a' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(records.rebuild[0], { sourceId: 'a' });
  });

  it('S17 rebuild 抛 SourcesRebuildError(EBUSY) → 409 EBUSY', async () => {
    rebuildImpl = async () => {
      throw new SourcesRebuildError('索引重建进行中', { code: 'EBUSY' });
    };
    const res = await send(port, { method: 'POST', path: '/api/index/rebuild', headers: writeHeaders() });
    assert.equal(res.status, 409);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EBUSY');
  });

  it('S18 rebuild 抛 SourcesRebuildError(EINDEX) → 500 EINDEX', async () => {
    rebuildImpl = async () => {
      throw new SourcesRebuildError('索引数据库被占用', { code: 'EINDEX' });
    };
    const res = await send(port, { method: 'POST', path: '/api/index/rebuild', headers: writeHeaders() });
    assert.equal(res.status, 500);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EINDEX');
  });

  it('S19 GET /api/sessions 恒定 {supported:false, reason, items:[]}', async () => {
    const res = await send(port, { method: 'GET', path: '/api/sessions' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), { supported: false, reason: 'coming in Phase 3', items: [] });
  });

  it('S20 POST /api/shutdown 三条件齐 → 202 且 shutdown 在响应后执行', async () => {
    let calls = 0;
    const deps = makeDeps();
    deps.shutdown = () => {
      calls += 1;
    };
    const shutdownServer = createHttpServer({ gateway, config, console: deps });
    const shutdownPort = await listen(shutdownServer);
    const res = await send(shutdownPort, { method: 'POST', path: '/api/shutdown', headers: writeHeaders(), body: '{}' });
    assert.equal(res.status, 202);
    assert.deepEqual(res.json(), { ok: true, closing: true });
    await waitFor(() => calls === 1);
    assert.equal(calls, 1);
  });

  it('S21 无 shutdown 钩子 → 503', async () => {
    const res = await send(portNoShutdown, {
      method: 'POST',
      path: '/api/shutdown',
      headers: writeHeaders(),
      body: '{}',
    });
    assert.equal(res.status, 503);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EUNAVAILABLE');
  });

  it('S22 GET /api/settings/overview 形状与真实端口一致', async () => {
    const res = await send(port, { method: 'GET', path: '/api/settings/overview' });
    assert.equal(res.status, 200);
    const body = res.json() as Record<string, any>;
    const { uptimeMs, ...rest } = body;
    assert.ok(typeof uptimeMs === 'number' && uptimeMs >= 0);
    const version = (JSON.parse(readFileSync(path.join(WORKSPACE_ROOT, 'package.json'), 'utf8')) as { version: string }).version;
    assert.deepEqual(rest, {
      version,
      server: { host: '127.0.0.1', port, url: `http://127.0.0.1:${port}` },
      dataDir: DATA_DIR,
      paths: {
        config: path.join(DATA_DIR, 'config.json'),
        index: path.join(DATA_DIR, 'index.db'),
        dshProfile: path.join(DATA_DIR, 'dsh-profile'),
        logs: path.join(DATA_DIR, 'logs'),
      },
      config: { digest: 'digest-config', valid: true, invalid: [] },
      llm: {
        model: LLM_VIEW.model,
        baseUrl: LLM_VIEW.baseUrl,
        reasoningEffort: LLM_VIEW.reasoningEffort,
        keyConfigured: true,
        keySource: 'dpapi',
        answerAvailable: false,
        availableReasoningEfforts: ['off', 'low', 'medium', 'high'],
        availableReasoningEffortsSource: 'catalog',
      },
      openviking: {
        mode: 'multi',
        baseUrl: SOURCES_VIEW.openviking.baseUrl,
        kbUri: SOURCES_VIEW.openviking.kbUri,
        project: SOURCES_VIEW.openviking.project,
        sourceCount: 2,
        enabledCount: 1,
        defaultProject: 'proj-a',
        warnings: SOURCES_VIEW.warnings,
      },
      index: { built: true, documents: 12, sections: 34, bySource: SOURCES_VIEW.index.bySource },
      stats: {
        retrieval: { count: 4, degraded: 1, p50: 12, p95: 30 },
        feedback: { count: 2, negative: 1, withQuery: 2 },
      },
      sessions: { supported: false, reason: 'coming in Phase 3' },
      tray: { supported: false, reason: '托盘宿主为独立进程，服务侧不可探测（T8 后如需真实状态再扩展）' },
    });
  });

  it('S23 overview?probe=1 调一次 sources.test 并透传 ok；失败仍 200', async () => {
    const ok = await send(port, { method: 'GET', path: '/api/settings/overview?probe=1' });
    assert.equal(ok.status, 200);
    assert.equal(records.sourcesTest.length, 1);
    assert.deepEqual(records.sourcesTest[0], { sourceId: 'a' });
    assert.deepEqual((ok.json() as { openviking: { connectivity: unknown } }).openviking.connectivity, {
      ok: true,
      latencyMs: 7,
      kbReachable: true,
    });

    resetRecords();
    sourcesTestImpl = async () => ({ ok: false, latencyMs: 11, baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://resources/a', kbReachable: false, error: '连接被拒绝' });
    const failed = await send(port, { method: 'GET', path: '/api/settings/overview?probe=1' });
    assert.equal(failed.status, 200);
    assert.deepEqual((failed.json() as { openviking: { connectivity: unknown } }).openviking.connectivity, {
      ok: false,
      latencyMs: 11,
      kbReachable: false,
      error: '连接被拒绝',
    });
  });

  it('S23b F5：probe 抛异常 → 200 且 connectivity.error 为固定文案（不回显 err.message）', async () => {
    sourcesTestImpl = async () => {
      throw new Error('boom D:\\secret\\config.json');
    };
    const res = await send(port, { method: 'GET', path: '/api/settings/overview?probe=1' });
    assert.equal(res.status, 200);
    const body = res.json() as { openviking: { connectivity: { ok: boolean; error?: string } } };
    assert.equal(body.openviking.connectivity.ok, false);
    assert.equal(body.openviking.connectivity.error, '探测失败（详情见服务日志）');
    assert.equal(res.body.includes('boom'), false);
    assert.equal(res.body.includes('secret'), false);
    assert.equal(logs.some((line) => line.includes('overview probe failed')), true);
  });

  it('S24 请求体 300KB → 413 ETOOLARGE；60KB 非法 JSON → 400 EINVALID', async () => {
    const big = await fetch(`http://127.0.0.1:${port}/api/settings/llm`, {
      method: 'PUT',
      headers: writeHeaders(),
      body: JSON.stringify({ baseUrl: 'x', pad: 'y'.repeat(300 * 1024) }),
    });
    assert.equal(big.status, 413);
    assert.equal(((await big.json()) as { error: { code: string } }).error.code, 'ETOOLARGE');
    const invalid = await fetch(`http://127.0.0.1:${port}/api/settings/llm`, {
      method: 'PUT',
      headers: writeHeaders(),
      body: 'z'.repeat(60 * 1024),
    });
    assert.equal(invalid.status, 400);
    assert.equal(((await invalid.json()) as { error: { code: string } }).error.code, 'EINVALID');
  });

  it('S24b R-50：PUT /api/settings/sources 300KB → 413 ETOOLARGE 且门面未被调用', async () => {
    // S24 只覆盖 llm 路由；sources 路由是独立的读体入口，上限必须单独锁（同一 256KB 契约）。
    resetRecords();
    const big = await fetch(`http://127.0.0.1:${port}/api/settings/sources`, {
      method: 'PUT',
      headers: writeHeaders(),
      body: JSON.stringify({ mode: 'single', pad: 'y'.repeat(300 * 1024) }),
    });
    assert.equal(big.status, 413);
    assert.equal(((await big.json()) as { error: { code: string } }).error.code, 'ETOOLARGE');
    assert.equal(records.sourcesSave.length, 0, '超限请求不得触达门面');
  });

  it('S25 索引重建路由方法不匹配 → 405 + allow:POST', async () => {
    const res = await getRequest('/api/index/rebuild');
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');
  });

  it('S26 rebuild 未知字段 → 400 EINVALID 且门面未被调用', async () => {
    const res = await send(port, {
      method: 'POST',
      path: '/api/index/rebuild',
      headers: writeHeaders(),
      body: JSON.stringify({ nope: true }),
    });
    assert.equal(res.status, 400);
    assert.equal((res.json() as { error: { code: string } }).error.code, 'EINVALID');
    assert.equal(records.rebuild.length, 0);
  });

  it('S27 POST /api/sessions → 405 + allow:GET', async () => {
    const res = await send(port, { method: 'POST', path: '/api/sessions' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'GET');
  });

  it('S28 F6：shutdown 钩子抛错 → 202 且经 deps.log 记录诊断', async () => {
    const deps = makeDeps();
    deps.shutdown = () => {
      throw new Error('close boom');
    };
    const shutdownServer = createHttpServer({ gateway, config, console: deps });
    const shutdownPort = await listen(shutdownServer);
    const res = await send(shutdownPort, {
      method: 'POST',
      path: '/api/shutdown',
      headers: writeHeaders(),
      body: '{}',
    });
    assert.equal(res.status, 202);
    assert.deepEqual(res.json(), { ok: true, closing: true });
    await waitFor(() => logs.some((line) => line.includes('shutdown 调用失败')));
    assert.equal(logs.some((line) => line.includes('close boom')), true);
  });
});
