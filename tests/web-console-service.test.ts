/**
 * T5 真实 `startService` 端到端（t5-plan §6.1 I1-I10）。
 *
 * 断言口径：真实副作用（config.json 落盘、热应用重建组件、密钥不落明文、shutdown 释放端口/锁）。
 * 全程只写 `<repo>/.tmp/tests` 临时目录；不 boot DSH、不触网（gateway/answer 用记录型替身）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

const KEY_ENV = 'SYNAPTEX_T5_KEY';
const CANARY = 'sk-t5-canary-4f1c9d2e';
const PACKAGE_VERSION = (JSON.parse(
  readFileSync(path.join(WORKSPACE_ROOT, 'package.json'), 'utf8'),
) as { version: string }).version;

function makeConfig(): AppConfig {
  const base = defaultConfig();
  const llm = base.llm;
  assert.ok(llm);
  return { ...base, llm: { ...llm, apiKeyEnv: KEY_ENV } };
}

interface Started {
  service: ServiceHandle;
  dir: string;
  gateways: number[];
}

async function startForTest(prefix: string): Promise<Started> {
  const dir = makeTempDir(prefix);
  const gateways: number[] = [];
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    secretStore: createMemorySecretStore('sk-initial'),
    createGateway: (): GatewayRunner => {
      gateways.push(gateways.length + 1);
      const gateway: GatewayRunner = {
        async search(query: string): Promise<SearchResponse> {
          return { query, results: [], latencyMs: 1, degraded: false };
        },
      };
      return gateway;
    },
    createAnswer: () => undefined,
    createMemoryTools: () => [],
    log: null,
    info: () => undefined,
    error: () => undefined,
  });
  return { service, dir, gateways };
}

function jsonHeaders(): Record<string, string> {
  return { 'content-type': 'application/json', 'x-synaptex-request': '1' };
}

interface JsonResponse {
  status: number;
  text: string;
  body: any;
}

async function getJson(baseUrl: string, pathname: string): Promise<JsonResponse> {
  const res = await fetch(`${baseUrl}${pathname}`);
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}

async function putJson(baseUrl: string, pathname: string, payload: unknown): Promise<JsonResponse> {
  return sendJson(baseUrl, 'PUT', pathname, payload);
}

async function postJson(baseUrl: string, pathname: string, payload: unknown): Promise<JsonResponse> {
  return sendJson(baseUrl, 'POST', pathname, payload);
}

async function sendJson(
  baseUrl: string,
  method: string,
  pathname: string,
  payload: unknown,
): Promise<JsonResponse> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: jsonHeaders(),
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('Web 控制台真实服务端到端（T5）', () => {
  let started: Started;
  let baseUrl = '';
  let configPath = '';

  before(async () => {
    started = await startForTest('t5-web-service-');
    baseUrl = `http://127.0.0.1:${started.service.port}`;
    configPath = path.join(started.dir, 'config.json');
  });

  after(async () => {
    try {
      await started.service.close();
    } finally {
      cleanupTempDir(started.dir);
    }
  });

  it('I1 三条 GET 均 200；overview 的端口/数据目录/版本与真实一致', async () => {
    const llm = await getJson(baseUrl, '/api/settings/llm');
    const sources = await getJson(baseUrl, '/api/settings/sources');
    const overview = await getJson(baseUrl, '/api/settings/overview');
    assert.equal(llm.status, 200);
    assert.equal(sources.status, 200);
    assert.equal(overview.status, 200);
    assert.equal(overview.body.server.port, started.service.port);
    assert.equal(overview.body.dataDir, started.service.dataDir);
    assert.equal(overview.body.version, PACKAGE_VERSION);
    assert.equal(overview.body.sessions.supported, true);
  });

  it('I2 PUT llm：落盘 + 内存密钥状态 + 热应用重建 + 磁盘无 canary', async () => {
    const beforeGateways = started.gateways.length;
    const overview = await getJson(baseUrl, '/api/settings/overview');
    const res = await putJson(baseUrl, '/api/settings/llm', {
      baseUrl: 'https://llm.example.com/v2',
      api: 'chat-completions',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      apiKeyEnv: KEY_ENV,
      apiKey: CANARY,
      expectedDigest: overview.body.config.digest,
    });
    assert.equal(res.status, 200, res.text);
    const text = readFileSync(configPath, 'utf8');
    const disk = JSON.parse(text) as { llm?: { reasoningEffort?: string } };
    assert.equal(disk.llm?.reasoningEffort, 'low');
    assert.equal(text.includes(CANARY), false);
    assert.equal(res.text.includes(CANARY), false);
    assert.equal(started.service.llm.view().keyConfigured, true);
    assert.equal(started.service.llm.view().keySource, 'dpapi');
    assert.equal(started.gateways.length, beforeGateways + 1);
  });

  it('I3 PUT 后同一进程内 GET llm 返回新值且不回显 canary', async () => {
    const llm = await getJson(baseUrl, '/api/settings/llm');
    assert.equal(llm.status, 200);
    assert.equal(llm.body.baseUrl, 'https://llm.example.com/v2');
    assert.equal(llm.body.reasoningEffort, 'low');
    assert.equal(llm.body.keyConfigured, true);
    assert.equal(llm.text.includes(CANARY), false);
  });

  it('I4 非法档位 → 400 EINVALID + fields，配置文件不变', async () => {
    const overview = await getJson(baseUrl, '/api/settings/overview');
    const before = readFileSync(configPath, 'utf8');
    const res = await putJson(baseUrl, '/api/settings/llm', {
      baseUrl: 'https://llm.example.com/v2',
      model: 'deepseek-flash',
      reasoningEffort: 'ultra',
      apiKeyEnv: KEY_ENV,
      expectedDigest: overview.body.config.digest,
    });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.body.error.code, 'EINVALID');
    assert.equal(res.body.error.fields[0].path, 'llm.reasoningEffort');
    // 真实文案由 llm-catalog 的 unsupportedEffort 生成：「…不支持 "ultra"，可选：auto/off/...」。
    assert.match(res.body.error.fields[0].message, /可选[:：].*auto\/off\/low\/medium\/high/);
    assert.equal(readFileSync(configPath, 'utf8'), before);
  });

  it('I5 过期 expectedDigest → 409 ECONFLICT，配置文件不变', async () => {
    const before = readFileSync(configPath, 'utf8');
    const res = await putJson(baseUrl, '/api/settings/llm', {
      baseUrl: 'https://llm.example.com/v2',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      apiKeyEnv: KEY_ENV,
      expectedDigest: 'digest-that-is-stale',
    });
    assert.equal(res.status, 409, res.text);
    assert.equal(res.body.error.code, 'ECONFLICT');
    assert.equal(readFileSync(configPath, 'utf8'), before);
  });

  it('I6 PUT sources 单源 → 200、落盘 openviking 变更且删掉 sources/defaultProject', async () => {
    const view = await getJson(baseUrl, '/api/settings/sources');
    const res = await putJson(baseUrl, '/api/settings/sources', {
      mode: 'single',
      openviking: {
        baseUrl: 'http://127.0.0.1:1933',
        kbUri: 'viking://resources/mlbb/battle',
        project: 't5-proj',
      },
      expectedDigest: view.body.digest,
    });
    assert.equal(res.status, 200, res.text);
    // t5-plan I6 写 false 有误；T4 真值表（sources.ts:274-289）project 变更 → true，按真实实现断言。
    assert.equal(res.body.requiresIndexRebuild, true);
    const disk = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(disk.openviking, {
      baseUrl: 'http://127.0.0.1:1933',
      kbUri: 'viking://resources/mlbb/battle',
      project: 't5-proj',
    });
    assert.equal('sources' in disk, false);
    assert.equal('defaultProject' in disk, false);
    assert.equal(started.service.sources.view().mode, 'single');
  });

  it('I7 PUT sources 多源 → 落盘 2 条、requiresIndexRebuild、索引行未索引', async () => {
    const view = await getJson(baseUrl, '/api/settings/sources');
    const res = await putJson(baseUrl, '/api/settings/sources', {
      mode: 'multi',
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
          baseUrl: 'http://127.0.0.1:1933',
          kbUri: 'viking://resources/b',
          project: 'proj-b',
          scope: 'global',
          enabled: true,
        },
      ],
      defaultProject: 'proj-a',
      expectedDigest: view.body.digest,
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.requiresIndexRebuild, true);
    const disk = JSON.parse(readFileSync(configPath, 'utf8')) as { sources?: unknown[] };
    assert.equal(Array.isArray(disk.sources), true);
    assert.equal(disk.sources?.length, 2);
    const after = await getJson(baseUrl, '/api/settings/sources');
    assert.equal(after.body.mode, 'multi');
    assert.equal(after.body.index.bySource.length, 2);
    for (const row of after.body.index.bySource as Array<{ configured: boolean; indexed: boolean }>) {
      assert.equal(row.configured, true);
      assert.equal(row.indexed, false);
    }
    assert.equal(started.service.sources.view().mode, 'multi');
  });

  it('I9 PUT llm 响应键集固定（不泄漏 apiKey/details）', async () => {
    const overview = await getJson(baseUrl, '/api/settings/overview');
    const res = await putJson(baseUrl, '/api/settings/llm', {
      baseUrl: 'https://llm.example.com/v2',
      api: 'chat-completions',
      model: 'deepseek-flash',
      reasoningEffort: 'medium',
      apiKeyEnv: KEY_ENV,
      expectedDigest: overview.body.config.digest,
    });
    assert.equal(res.status, 200, res.text);
    const allowed = new Set([
      'applied',
      'noop',
      'changed',
      'diff',
      'digest',
      'disposeTimedOut',
      'keySource',
      'availableReasoningEfforts',
      'backupPath',
      'disposeError',
    ]);
    const keys = Object.keys(res.body).sort();
    for (const key of keys) assert.equal(allowed.has(key), true, `意外字段：${key}`);
    for (const required of ['applied', 'noop', 'changed', 'diff', 'digest', 'disposeTimedOut', 'keySource', 'availableReasoningEfforts']) {
      assert.equal(keys.includes(required), true, `缺少字段：${required}`);
    }
    assert.equal(res.text.includes(CANARY), false);
    assert.equal(res.text.includes('apiKey"'), false);
    assert.equal(keys.includes('apiKey'), false);
  });

  it('I10 overview 的 config.digest 与 PUT 形成乐观锁闭环，paths.config 正确', async () => {
    const before = await getJson(baseUrl, '/api/settings/overview');
    const res = await putJson(baseUrl, '/api/settings/llm', {
      baseUrl: 'https://llm.example.com/v2',
      api: 'chat-completions',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
      apiKeyEnv: KEY_ENV,
      expectedDigest: before.body.config.digest,
    });
    assert.equal(res.status, 200, res.text);
    const after = await getJson(baseUrl, '/api/settings/overview');
    assert.equal(after.body.config.digest, res.body.digest);
    assert.equal(after.body.paths.config, path.join(started.dir, 'config.json'));
    assert.equal(after.body.paths.config, configPath);
  });

  it('I8 POST /api/shutdown → 202 后端口与锁文件在 2s 内释放', async () => {
    const second = await startForTest('t5-web-shutdown-');
    try {
      const lockPath = path.join(second.dir, 'synaptex.lock');
      assert.equal(existsSync(lockPath), true);
      const res = await postJson(`http://127.0.0.1:${second.service.port}`, '/api/shutdown', {});
      assert.equal(res.status, 202, res.text);
      assert.deepEqual(res.body, { ok: true, closing: true });
      await waitFor(() => second.service.server.listening === false && !existsSync(lockPath));
      assert.equal(second.service.server.listening, false);
      assert.equal(existsSync(lockPath), false);
    } finally {
      await second.service.close();
      cleanupTempDir(second.dir);
    }
  });
});
