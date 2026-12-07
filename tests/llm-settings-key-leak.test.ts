/**
 * T3 独立测试复核（S3/S7）：密钥泄露面全通道扫描。
 *
 * 用真实 `startService`（真实 T2 事务 + 真实 LLM 门面 + 真实运行时 profile）走完
 * 「保存 → 测试连接 → 失败保存 → clear → 热应用」，断言 canary **不出现**在：
 * `config.json`、`cordis.patch.yml`、`llm.bin`（base64 解码后）、全部日志行、全部错误 message、
 * HTTP 响应体、`JSON.stringify(settings.snapshot())`、`JSON.stringify(view)`。
 *
 * 与服务端代码的差异：不伪造 HTTP `/api/settings/llm*`（T5 才接线），直接用 `service.llm` 门面
 * 触发同一条事务；HTTP 面扫描的是 T1 既有端点（/health、/api/config、/api/index/status、
 * /api/search、/api/answer），覆盖“当前已存在的响应面”。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createDpapiSecretStore, createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import type { SecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type {
  AnswerDigest,
  AnswerResult,
  AppConfig,
  GatewayRunner,
  SearchResponse,
} from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const KEY_ENV = 'SYNAPTEX_T3V_LEAK_KEY';
const CANARY = 'sk-canary-7f3c9a1e-LEAK';
const CANARY_FAIL = 'sk-canary-fail-2b8d4e6f-LEAK';
const EMPTY_ANSWER: AnswerDigest = { points: [], citations: [], chars: 0, tokensEstimate: 0 };

interface Started {
  service: ServiceHandle;
  dir: string;
  logs: string[];
}

function makeConfig(): AppConfig {
  const base = defaultConfig();
  return {
    ...base,
    llm: {
      ...(base.llm ?? {
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-flash',
        apiKeyEnv: KEY_ENV,
        api: 'chat-completions' as const,
        reasoningEffort: 'auto' as const,
      }),
      apiKeyEnv: KEY_ENV,
    },
  };
}

async function startForTest(secretStore: SecretStore, dataDir?: string): Promise<Started> {
  const dir = dataDir ?? makeTempDir('t3v-leak-');
  const logs: string[] = [];
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore,
    createGateway: (): GatewayRunner => ({
      async search(query: string): Promise<SearchResponse> {
        return { query, results: [], latencyMs: 1, degraded: false };
      },
    }),
    createAnswer: (input) => {
      if (input.config.llm?.model === 'boom-model') throw new Error('build boom（泄露面扫描）');
      return {
        async answer(query: string): Promise<AnswerResult> {
          return { query, answer: EMPTY_ANSWER, results: [], latencyMs: 1, degraded: false };
        },
        async dispose(): Promise<void> {
          return undefined;
        },
      };
    },
    createMemoryTools: () => [],
    log: null,
    info: (message) => logs.push(message),
    error: (message) => logs.push(message),
  });
  return { service, dir, logs };
}

async function stop(started: Started): Promise<void> {
  try {
    await started.service.close();
  } finally {
    cleanupTempDir(started.dir);
  }
}

function post(url: string, pathname: string, body: unknown): Promise<Response> {
  return fetch(`${url}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** 收集当前所有可达文本面（不含 env：env 是 T3 设计上的注入点，单独断言）。 */
async function collectSurfaces(started: Started): Promise<Array<{ name: string; text: string }>> {
  const { service, dir } = started;
  const surfaces: Array<{ name: string; text: string }> = [
    { name: 'logs', text: started.logs.join('\n') },
    { name: 'config.json', text: existsSync(path.join(dir, 'config.json'))
      ? readFileSync(path.join(dir, 'config.json'), 'utf8')
      : '' },
    { name: 'cordis.patch.yml', text: existsSync(path.join(dir, 'dsh-profile', 'cordis.patch.yml'))
      ? readFileSync(path.join(dir, 'dsh-profile', 'cordis.patch.yml'), 'utf8')
      : '' },
    { name: 'snapshot', text: JSON.stringify(service.settings.snapshot()) },
    { name: 'view', text: JSON.stringify(service.llm.view()) },
  ];
  const endpoints: Array<[string, () => Promise<string>]> = [
    ['/health', async () => (await fetch(`${service.url}/health`)).text()],
    ['/api/config', async () => (await fetch(`${service.url}/api/config`)).text()],
    ['/api/index/status', async () => (await fetch(`${service.url}/api/index/status`)).text()],
    ['/api/search', async () => (await post(service.url, '/api/search', { query: 'canary 扫描' })).text()],
    ['/api/answer', async () => (await post(service.url, '/api/answer', { query: 'canary 扫描' })).text()],
  ];
  for (const [name, read] of endpoints) {
    surfaces.push({ name: `http ${name}`, text: await read() });
  }
  return surfaces;
}

function assertNoCanary(surfaces: Array<{ name: string; text: string }>, canary: string): void {
  for (const surface of surfaces) {
    assert.equal(
      surface.text.includes(canary),
      false,
      `canary 出现在 ${surface.name}：${surface.text.slice(0, 300)}`,
    );
  }
}

describe('密钥泄露面（独立）：保存 → 测试连接 → 失败保存 → clear → 热应用', () => {
  it('canary 不出现在 config/profile/日志/错误/HTTP/snapshot/view；clear 后 env 也不再持有', async () => {
    const secret = createMemorySecretStore('sk-preexisting');
    const started = await startForTest(secret);
    try {
      // ① 保存：带 canary key + 改 model（走完整热应用：写密钥 → 渲染 profile → 重建组件）。
      await started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-pro',
        reasoningEffort: 'high',
        apiKeyEnv: KEY_ENV,
        apiKey: CANARY,
      });
      assert.equal(await secret.get(), CANARY, 'canary 应只存在于 SecretStore');
      assert.equal(process.env[KEY_ENV], CANARY, 'env 是设计上的注入点（R3 已知风险）');

      // ② 测试连接：本地 loopback 网关把 key 回显到 500 响应体里 → detail 必须脱敏。
      const echoServer = createServer((request, response) => {
        response.statusCode = 500;
        response.setHeader('content-type', 'text/plain');
        response.end(`upstream rejected key ${CANARY} (Authorization: Bearer ${CANARY})`);
        request.resume();
      });
      await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
      try {
        const port = (echoServer.address() as AddressInfo).port;
        const tested = await started.service.llm.test({ baseUrl: `http://127.0.0.1:${port}` });
        assert.equal(tested.ok, false);
        assert.equal(JSON.stringify(tested).includes(CANARY), false, '测试连接结果不得含 key');
        assert.match(tested.detail ?? '', /\*\*\*/, 'detail 应带脱敏占位符');
        assertNoCanary(await collectSurfaces(started), CANARY);
      } finally {
        await new Promise<void>((resolve) => echoServer.close(() => resolve()));
      }

      // ③ 失败保存：build 失败 → 错误 message / 日志 / env 都不得留 CANARY_FAIL。
      const beforeFailEnv = process.env[KEY_ENV];
      await assert.rejects(
        () => started.service.llm.save({
          baseUrl: 'https://llm.example.com/v1',
          model: 'boom-model',
          reasoningEffort: 'auto',
          apiKeyEnv: KEY_ENV,
          apiKey: CANARY_FAIL,
        }),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'EBUILD');
          assert.equal(String(err).includes(CANARY_FAIL), false, '失败错误不得含待保存 key');
          return true;
        },
      );
      assert.equal(process.env[KEY_ENV], beforeFailEnv, '失败保存后 env 恢复为上一次成功状态');
      assertNoCanary(await collectSurfaces(started), CANARY_FAIL);

      // ④ clear：撤销 env、删除密钥；之后 canary 不得再出现在任何面。
      await started.service.llm.clearKey();
      assert.equal(await secret.get(), undefined);
      assert.equal(KEY_ENV in process.env, false, 'clearKey 后 env 注入必须撤销');
      assert.equal(started.service.llm.view().keySource, 'none');
      assertNoCanary(await collectSurfaces(started), CANARY);
    } finally {
      await stop(started);
      delete process.env[KEY_ENV];
    }
  });

  it('llm.bin（Windows 真实 DPAPI）：单行 base64，解码后不含明文 canary；clear 删除文件', async (t) => {
    if (process.platform !== 'win32') {
      t.skip('非 Windows：无 DPAPI（CI Linux 不跑，spec §4.2）');
      return;
    }
    const dir = makeTempDir('t3v-leak-dpapi-');
    const store = createDpapiSecretStore({ dataDir: dir });
    if (!store.available()) {
      t.skip('本机 PowerShell/DPAPI 不可用');
      cleanupTempDir(dir);
      return;
    }
    const started = await startForTest(store, dir);
    try {
      await started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-pro',
        reasoningEffort: 'medium',
        apiKeyEnv: KEY_ENV,
        apiKey: CANARY,
      });
      const file = store.path;
      assert.equal(existsSync(file), true, '应写出 secrets/llm.bin');
      const raw = readFileSync(file, 'utf8');
      assert.equal(raw.endsWith('\n'), true, '文件应以换行结尾');
      assert.equal(raw.trim().includes('\n'), false, '文件必须是单行 base64');
      assert.match(raw.trim(), /^[A-Za-z0-9+/]+={0,2}$/, '文件内容必须是合法 base64');
      const decoded = Buffer.from(raw.trim(), 'base64');
      assert.ok(decoded.length > 0, '解码后应是非空 DPAPI blob');
      assert.equal(
        decoded.includes(Buffer.from(CANARY, 'utf8')),
        false,
        'base64 解码后的密文不得含明文 canary',
      );
      assert.equal(raw.includes(CANARY), false, 'base64 文本本身也不得含明文');
      assert.equal(await store.get(), CANARY, 'DPAPI 往返必须能读回原值');

      // 文件权限（真实取证）：交给报告里的 icacls/stat 证据；这里只断言文件位于 dataDir/secrets。
      assert.equal(file, path.join(started.dir, 'secrets', 'llm.bin'));
      assert.deepEqual(readdirSync(path.dirname(file)).sort(), ['llm.bin'], 'secrets 目录不得留临时文件');

      await started.service.llm.clearKey();
      assert.equal(existsSync(file), false, 'clearKey 必须删除 llm.bin');
      assert.equal(await store.get(), undefined);
      assert.equal(process.env[KEY_ENV], undefined);
    } finally {
      await stop(started);
      delete process.env[KEY_ENV];
      if (existsSync(dir)) {
        // 兜底：startForTest 已清理自己的临时目录；这里再容错清理一次（严格位于 .tmp/tests）。
        cleanupTempDir(dir);
      }
    }
  });

  it('非 Windows：注入 spawn 失败 → set/get 均 ENOTSUP，不 spawn、不落任何明文文件', async () => {
    const dir = makeTempDir('t3v-notsup-');
    let spawnCalls = 0;
    const store = createDpapiSecretStore({
      dataDir: dir,
      platform: 'linux',
      probe: () => true,
      spawn: (() => {
        spawnCalls += 1;
        throw new Error('不得 spawn');
      }) as never,
    });
    try {
      assert.equal(store.available(), false);
      await assert.rejects(
        () => store.set(CANARY),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'ENOTSUP');
          assert.equal(String(err).includes(CANARY), false, '错误不得含明文 key');
          return true;
        },
      );
      await assert.rejects(
        () => store.get(),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'ENOTSUP');
          return true;
        },
      );
      assert.equal(spawnCalls, 0, '不可用时不得 spawn（无明文 fallback 尝试）');
      assert.deepEqual(readdirSync(dir), [], 'dataDir 下不得出现任何密钥文件/目录');
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('llm-test 回退与真实计时（独立）', () => {
  it('/models 返回非 JSON 200 → 仍视为成功；/models 500 → 回退 chat 并在 detail 说明', async () => {
    const { testLlmConnection } = await import('../src/settings/llm-test.js');
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/models')) {
        return new Response('<html>not json</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await testLlmConnection(
      { baseUrl: 'https://gw.example.com/v1', model: 'deepseek-flash', apiKeyEnv: KEY_ENV },
      { fetchImpl, apiKey: 'sk-test' },
    );
    assert.equal(result.ok, true, '200 但非 JSON 的 /models 按"模型列表不可判定"仍成功');
    assert.equal(calls.length, 1);
  });

  it('回退路径：/models 500 → POST /chat/completions，body 最小', async () => {
    const { testLlmConnection } = await import('../src/settings/llm-test.js');
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, ...(init?.method === undefined ? {} : { method: init.method }), ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
      if (url.endsWith('/models')) return new Response('oops', { status: 500 });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await testLlmConnection(
      { baseUrl: 'https://gw.example.com/v1', model: 'deepseek-pro', apiKeyEnv: KEY_ENV, reasoningEffort: 'high' },
      { fetchImpl, apiKey: 'sk-test' },
    );
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.method, 'GET');
    assert.equal(calls[1]?.method, 'POST');
    assert.match(calls[1]?.body ?? '', /"max_tokens":1/);
    assert.match(calls[1]?.body ?? '', /"reasoning_effort":"high"/);
    assert.match(result.detail ?? '', /\/models 不可用（HTTP 500）/, 'detail 应说明回退原因');
  });

  it('超时用真实墙钟：80ms 挂起 → 实测 elapsed ≥ 70ms 且 < 3s', async () => {
    const { testLlmConnection } = await import('../src/settings/llm-test.js');
    const hanging = ((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as typeof fetch;
    const startedAt = performance.now();
    const result = await testLlmConnection(
      { baseUrl: 'https://gw.example.com/v1', model: 'deepseek-flash', apiKeyEnv: KEY_ENV },
      { fetchImpl: hanging, apiKey: 'sk-test', timeoutMs: 80 },
    );
    const elapsed = performance.now() - startedAt;
    assert.equal(result.ok, false);
    assert.match(result.detail ?? '', />80ms/);
    assert.ok(elapsed >= 70, `真实耗时 ${elapsed}ms 应 ≥ 超时阈值（不依赖注入时钟）`);
    assert.ok(elapsed < 3_000, `真实耗时 ${elapsed}ms 不应远超超时阈值`);
    assert.ok(result.latencyMs >= 70, `latencyMs=${result.latencyMs} 应由真实时钟计算`);
  });
});
