/**
 * R-50（T9-B）：`POST /api/index/rebuild` 的「按 source 失败仍 **200**」契约 —— 真实 `startService`。
 *
 * 缺口来源（t9-plan §2.2）：HTTP 层已覆盖「未知 sourceId → 400」「EBUSY → 409」「EINDEX → 500」，
 * 但没有覆盖**业务结果**形态：某个 source 连不上时，路由必须回 `200 + ok:false + errors[]`
 * （单源失败不得升级成 500），且失败后仍留下一个可用的空索引库（`created:true`），
 * 让管理页能展示「索引为空 + 哪些源失败」而不是一个错误页。
 *
 * 只写 `makeTempDir()` 的 `<repo>/.tmp/tests/**`；gateway/answer 用替身（不触网、不 boot DSH）。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { startOpenVikingMock } from './helpers/openviking-mock.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const KEY_ENV = 'SYNAPTEX_T9_REBUILD_HTTP_KEY';

interface JsonResponse {
  status: number;
  text: string;
  body: any;
}

function jsonHeaders(): Record<string, string> {
  return { 'content-type': 'application/json', 'x-synaptex-request': '1' };
}

async function getJson(baseUrl: string, pathname: string): Promise<JsonResponse> {
  const res = await fetch(`${baseUrl}${pathname}`);
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}

async function postJson(baseUrl: string, pathname: string, payload: unknown): Promise<JsonResponse> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}

/**
 * 取一个「刚被关闭过」的端口作为不可达 source：比固定端口（如 `127.0.0.1:9`）稳，
 * 不会因为本机恰好有别的进程监听而变成慢超时。
 */
async function closedPortBaseUrl(): Promise<string> {
  const mock = await startOpenVikingMock({ docs: [] });
  const url = mock.url;
  await mock.close();
  return url;
}

function makeConfig(baseUrl: string): AppConfig {
  const base = defaultConfig();
  const llm = base.llm;
  assert.ok(llm, 'defaultConfig 必须带 llm 段');
  return {
    ...base,
    llm: { ...llm, apiKeyEnv: KEY_ENV },
    openviking: { ...base.openviking, baseUrl },
  };
}

describe('POST /api/index/rebuild：按 source 失败仍 200（R-50）', () => {
  it('唯一 source 连不上 → 200 + ok:false + errors「default: …」+ created:true + 空库可用', async () => {
    const deadUrl = await closedPortBaseUrl();
    const dir = makeTempDir('t9-rebuild-http-');
    let service: ServiceHandle | undefined;
    try {
      service = await startService({
        config: makeConfig(deadUrl),
        dataDir: dir,
        port: 0,
        lockFile: null,
        secretStore: createMemorySecretStore('sk-t9-rebuild-http'),
        createGateway: (): GatewayRunner => ({
          async search(query: string): Promise<SearchResponse> {
            return { query, results: [], latencyMs: 1, degraded: false };
          },
        }),
        createAnswer: () => undefined,
        createMemoryTools: () => [],
        log: null,
        info: () => undefined,
        error: () => undefined,
      });
      const baseUrl = `http://127.0.0.1:${service.port}`;

      const res = await postJson(baseUrl, '/api/index/rebuild', {});
      // ① 关键契约：业务失败仍是 200（不是 500），且带结构化 errors。
      assert.equal(res.status, 200, res.text);
      const body = res.body as {
        ok: boolean;
        multi: boolean;
        enabledCount: number;
        prune: string;
        errors: string[];
        sources: Array<{ id: string; error?: string }>;
        created: boolean;
        elapsedMs: number;
      };
      assert.equal(body.ok, false, '连不上的 source 必须如实报 ok:false');
      assert.equal(body.multi, false, '默认配置是单 source 运行');
      assert.equal(body.enabledCount, 1);
      assert.equal(body.prune, 'skipped-failures', '有失败时不得 prune（避免误删旧行）');
      assert.equal(Array.isArray(body.errors), true);
      assert.equal(body.errors.length, 1, `应恰好一条 source 级错误：${JSON.stringify(body.errors)}`);
      assert.match(String(body.errors[0]), /^default: \S/, `错误摘要需带 source 前缀与实际原因：${body.errors[0]}`);
      assert.equal(body.sources.length, 1);
      assert.equal(body.sources[0]?.id, 'default');
      assert.equal(typeof body.sources[0]?.error, 'string');
      assert.equal(body.created, true, '首次重建应创建 index.db（即使 source 失败）');
      assert.equal(typeof body.elapsedMs, 'number');

      // ② 真实副作用：库文件存在，且状态面诚实报「空库已建」（不是 500 / 不是未构建）。
      assert.equal(existsSync(path.join(dir, 'index.db')), true);
      const status = await getJson(baseUrl, '/api/index/status');
      assert.equal(status.status, 200, status.text);
      assert.deepEqual(status.body, { built: true, documents: 0, sections: 0 });
    } finally {
      try {
        await service?.close();
      } finally {
        delete process.env[KEY_ENV];
        cleanupTempDir(dir);
      }
    }
  });
});

it('first successful rebuild enables indexed answers without restart', async () => {
  const dir = makeTempDir('first-rebuild-');
  const mock = await startOpenVikingMock({ docs: [] });
  let service: ServiceHandle | undefined;
  try {
    service = await startService({ config: makeConfig(mock.url), dataDir: dir, port: 0,
      secretStore: createMemorySecretStore('mock-only'), createMemoryTools: () => [],
      log: null, info: () => {}, error: () => {} });
    const body = { query: 'no candidates' };
    assert.equal((await postJson(service.url, '/api/answer', body)).status, 503);
    const result = await postJson(service.url, '/api/index/rebuild', {});
    assert.equal(result.body.sectionsVisible, true);
    assert.equal((await postJson(service.url, '/api/answer', body)).status, 200);
  } finally { await service?.close(); await mock.close(); cleanupTempDir(dir); }
});

it('two mock HTTP sources share URI and titles but expand independently across rebuilds', async () => {
  const dir = makeTempDir('two-http-');
  const uri = 'viking://kb/doc.md';
  const start = (label: string) => startOpenVikingMock({
    docs: [{ uri, content: '## shared\n' + label + '1\n## shared\n' + label + '2' }],
  });
  const a = await start('a');
  const b = await start('b');
  let service: ServiceHandle | undefined;
  try {
    const sources = [a,b].map((mock,i) => ({
      id: i ? 'b' : 'a', baseUrl: mock.url, project: 'p', kbUri: 'viking://kb', scope: 'project' as const, enabled: true,
    }));
    service = await startService({
      config: { ...makeConfig(a.url), sources, defaultProject: 'p' }, dataDir: dir, port: 0,
      secretStore: createMemorySecretStore(), createMemoryTools: () => [], log: null, info: () => {}, error: () => {},
    });
    const base = service.url;
    for (const body of [{}, { sourceId: 'a' }, { sourceId: 'b' }]) {
      const rebuilt = await postJson(base,'/api/index/rebuild',body);
      assert.equal(rebuilt.body.ok, true, rebuilt.text);
      const found = await postJson(base,'/api/search',{query:'shared', topK: 5});
      assert.equal(found.body.results.length, 4, found.text);
      const lookup = '/api/section?' + new URLSearchParams({ uri, heading: 'shared' });
      assert.equal((await getJson(base,lookup)).status, 409);
      const bodies = [];
      for (const hit of found.body.results) {
        const section = await getJson(base, lookup + '&sectionId=' + hit.sectionId);
        assert.equal(section.status, 200, section.text);
        assert.equal(section.body.text, hit.snippet);
        assert.equal(section.body.sourceId, hit.source);
        bodies.push(section.body.text);
      }
      assert.deepEqual(bodies.sort(), ['a1','a2','b1','b2']);
    }
    for (const next of [[sources[0]!, { ...sources[1]!, enabled: false }], [sources[0]!]]) {
      await service.sources.save({ mode: 'multi', defaultProject: 'p', sources: next });
      const res = await postJson(base, '/api/search', { query: 'shared' });
      assert.deepEqual(res.body.results.map((hit: {snippet: string}) => hit.snippet), ['a1','a2']);
    }
  } finally { await service?.close(); await a.close(); await b.close(); cleanupTempDir(dir); }
});
