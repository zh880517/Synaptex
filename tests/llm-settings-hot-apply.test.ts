/**
 * T3 热应用集成（真实 `startService` + 真实 T2 事务引擎 + 内存 SecretStore）。
 *
 * 断言口径（对齐验收 5）：保存后**新请求**用新配置（换 gateway / 换 answer 实例）、失败回滚保留旧件、
 * 重启后配置仍在；全程不写用户目录、不 boot DSH、不触网。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle, StartServiceOptions } from '../src/service/index.js';
import type {
  AnswerDigest,
  AnswerResult,
  AppConfig,
  GatewayRunner,
  SearchResponse,
} from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const KEY_ENV = 'SYNAPTEX_T3_HOT_KEY';
const CANARY = 'sk-hot-apply-canary-91ab77c3';
const EMPTY_ANSWER: AnswerDigest = { points: [], citations: [], chars: 0, tokensEstimate: 0 };

interface FakeGateway extends GatewayRunner {
  id: number;
  calls: number;
}

interface FakeAnswer {
  id: number;
  calls: number;
  disposed: boolean;
  waited: number;
}

interface Started {
  service: ServiceHandle;
  dir: string;
  logs: string[];
  gateways: FakeGateway[];
  answers: FakeAnswer[];
}

function makeConfig(overrides: Partial<NonNullable<AppConfig['llm']>> = {}): AppConfig {
  const base = defaultConfig();
  const llm = base.llm ?? {
    baseUrl: 'https://llm.example.com/v1',
    model: 'deepseek-flash',
    apiKeyEnv: KEY_ENV,
    api: 'chat-completions' as const,
  };
  return { ...base, llm: { ...llm, baseUrl: 'https://llm.example.com/v1', apiKeyEnv: KEY_ENV, ...overrides } };
}

/** 启动服务：dataDir 一律 makeTempDir；gateway/answer 用记录型替身。 */
async function startForTest(overrides: Partial<StartServiceOptions> = {}): Promise<Started> {
  const dir = overrides.dataDir ?? makeTempDir('llm-hot-');
  const logs: string[] = [];
  const gateways: FakeGateway[] = [];
  const answers: FakeAnswer[] = [];
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore: createMemorySecretStore('sk-initial'),
    createGateway: (): GatewayRunner => {
      const gateway: FakeGateway = {
        id: gateways.length + 1,
        calls: 0,
        async search(query: string): Promise<SearchResponse> {
          gateway.calls += 1;
          return { query, results: [], latencyMs: 1, degraded: false };
        },
      };
      gateways.push(gateway);
      return gateway;
    },
    createAnswer: () => {
      const state: FakeAnswer = { id: answers.length + 1, calls: 0, disposed: false, waited: 0 };
      answers.push(state);
      return {
        async answer(query: string): Promise<AnswerResult> {
          state.calls += 1;
          return { query, answer: EMPTY_ANSWER, results: [], latencyMs: 1, degraded: false };
        },
        async waitIdle(): Promise<{ drained: boolean; inFlight: number }> {
          state.waited += 1;
          return { drained: true, inFlight: 0 };
        },
        async dispose(): Promise<void> {
          state.disposed = true;
        },
      };
    },
    createMemoryTools: () => [],
    log: null,
    info: (message) => logs.push(message),
    error: (message) => logs.push(message),
    ...overrides,
  });
  return { service, dir, logs, gateways, answers };
}

async function stop(started: Started, removeDir = true): Promise<void> {
  try {
    await started.service.close();
  } finally {
    if (removeDir) cleanupTempDir(started.dir);
  }
}

/** 每次都删掉我们自己注入的 env（close() 应已撤销；这里兜底，避免污染其它用例）。 */
function scrubEnv(): void {
  delete process.env[KEY_ENV];
}

async function post(url: string, pathname: string, body: unknown): Promise<Response> {
  return fetch(`${url}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('热应用：运行时 profile 与保存', () => {
  it('启动即生成 <dataDir>/dsh-profile/cordis.patch.yml，内容按当前 LLM 设置渲染', async () => {
    const started = await startForTest();
    try {
      const patchPath = path.join(started.dir, 'dsh-profile', 'cordis.patch.yml');
      assert.equal(existsSync(patchPath), true, '启动必须生成运行时 profile');
      const text = readFileSync(patchPath, 'utf8');
      assert.ok(text.includes("        api: 'openai-completions'"), text);
      assert.ok(text.includes("          - id: 'deepseek-flash'"), text);
      assert.ok(text.includes("        apiKeyEnv: 'SYNAPTEX_T3_HOT_KEY'"), text);
      assert.equal(text.includes('openai-responses'), false, '不得保留旧的 responses 协议');

      assert.equal((await fetch(`${started.service.url}/health`)).status, 200);
      assert.equal(started.service.llm.view().model, 'deepseek-flash');
      // 日志只报来源，不报 key 名/值。
      assert.ok(
        started.logs.some((line) => line.includes('LLM key: source=dpapi')),
        started.logs.join('\n'),
      );
      assert.equal(started.logs.some((line) => line.includes(CANARY)), false);
    } finally {
      await stop(started);
      scrubEnv();
    }
  });

  it('保存后 config.json 与运行时 profile 都更新（新值持久化）', async () => {
    const started = await startForTest();
    try {
      const result = await started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-pro',
        reasoningEffort: 'high',
        apiKeyEnv: KEY_ENV,
      });
      assert.equal(result.applied, true);
      assert.equal(result.noop, false);
      // 首次写入时磁盘上还没有 config.json，diff 粒度是整段 `llm`（added）；之后才是字段级。
      assert.ok(
        result.changed.includes('llm') || result.changed.includes('llm.model'),
        `changed=${result.changed.join(',')}`,
      );
      const saved = JSON.parse(readFileSync(path.join(started.dir, 'config.json'), 'utf8')) as AppConfig;
      assert.equal(saved.llm?.model, 'deepseek-pro');
      assert.equal(saved.llm?.reasoningEffort, 'high');
      const patch = readFileSync(path.join(started.dir, 'dsh-profile', 'cordis.patch.yml'), 'utf8');
      assert.ok(patch.includes("          - id: 'deepseek-pro'"), patch);
      assert.ok(patch.includes("    model: 'deepseek-pro'"), 'agent-default-model 必须同步');
      assert.equal(started.service.llm.view().model, 'deepseek-pro');
    } finally {
      await stop(started);
      scrubEnv();
    }
  });
});

describe('热应用：新请求用新组件', () => {
  it('保存后 /api/search 打在新 gateway 上（旧 gateway 不再被调用）', async () => {
    const started = await startForTest();
    try {
      assert.equal((await post(started.service.url, '/api/search', { query: '第一次' })).status, 200);
      assert.equal(started.gateways[0]?.calls, 1);
      await started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-pro',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
      });
      assert.equal(started.gateways.length, 2, '热应用应重建 gateway');
      assert.equal((await post(started.service.url, '/api/search', { query: '第二次' })).status, 200);
      assert.equal(started.gateways[0]?.calls, 1, '旧 gateway 不得再收到请求');
      assert.equal(started.gateways[1]?.calls, 1, '新 gateway 应收到请求');
    } finally {
      await stop(started);
      scrubEnv();
    }
  });

  it('保存后 /api/answer 用新 answer 实例，旧实例先 waitIdle 再 dispose', async () => {
    const started = await startForTest();
    try {
      assert.equal((await post(started.service.url, '/api/answer', { query: '第一次' })).status, 200);
      assert.equal(started.answers[0]?.calls, 1);
      await started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-pro',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
      });
      assert.equal(started.answers.length, 2, '热应用应重建 answer');
      assert.equal(started.answers[0]?.disposed, true, '旧 answer 必须释放');
      assert.equal(started.answers[0]?.waited, 1, '释放前必须等在途答案');
      assert.equal((await post(started.service.url, '/api/answer', { query: '第二次' })).status, 200);
      assert.equal(started.answers[0]?.calls, 1, '旧 answer 不得再被调用');
      assert.equal(started.answers[1]?.calls, 1, '新 answer 应被调用');
    } finally {
      await stop(started);
      scrubEnv();
    }
  });
});

describe('热应用：失败回滚', () => {
  it('组件构建失败 → EBUILD，config.json 字节不变、profile 不变、旧组件仍在服务', async () => {
    const startedGateways: FakeGateway[] = [];
    const started = await startForTest({
      createGateway: (input) => {
        if (input.config.llm?.model === 'boom-model') throw new Error('gateway build boom');
        const gateway: FakeGateway = {
          id: startedGateways.length + 1,
          calls: 0,
          async search(query: string): Promise<SearchResponse> {
            gateway.calls += 1;
            return { query, results: [], latencyMs: 1, degraded: false };
          },
        };
        startedGateways.push(gateway);
        return gateway;
      },
    });
    try {
      // 先落一份 config.json 作为对照（这一步会成功）。
      await started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-flash',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
      });
      const configBefore = readFileSync(path.join(started.dir, 'config.json'), 'utf8');
      const patchBefore = readFileSync(path.join(started.dir, 'dsh-profile', 'cordis.patch.yml'), 'utf8');
      // 第一次保存已重建成第 2 个 gateway：当前生效的是最后一个。
      const liveGateway = startedGateways[startedGateways.length - 1];
      const gatewayCallsBefore = liveGateway?.calls ?? 0;

      await assert.rejects(
        () => started.service.llm.save({
          baseUrl: 'https://llm.example.com/v1',
          model: 'boom-model',
          reasoningEffort: 'high',
          apiKeyEnv: KEY_ENV,
        }),
        (err: unknown) => {
          const code = (err as { code?: string }).code;
          assert.equal(code, 'EBUILD', `应回 EBUILD，实际 ${String(code)}: ${String(err)}`);
          return true;
        },
      );
      assert.equal(readFileSync(path.join(started.dir, 'config.json'), 'utf8'), configBefore, 'config.json 必须字节不变');
      assert.equal(
        readFileSync(path.join(started.dir, 'dsh-profile', 'cordis.patch.yml'), 'utf8'),
        patchBefore,
        'profile 文本必须不变（beforePersist 未执行）',
      );
      // 旧组件仍在服务。
      assert.equal((await fetch(`${started.service.url}/health`)).status, 200);
      assert.equal((await post(started.service.url, '/api/search', { query: 'still alive' })).status, 200);
      assert.equal(liveGateway?.calls, gatewayCallsBefore + 1, '旧 gateway 仍在服务新请求');
      assert.equal(started.service.llm.view().model, 'deepseek-flash');
    } finally {
      await stop(started);
      scrubEnv();
    }
  });

  it('密钥写入失败 → 事务终止（EBUILD），config.json 不变、旧密钥保留', async () => {
    const dir = makeTempDir('llm-hot-secretfail-');
    const base = createMemorySecretStore('sk-old');
    try {
      const first = await startForTest({ dataDir: dir, secretStore: base });
      await first.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-flash',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
      });
      const configBefore = readFileSync(path.join(dir, 'config.json'), 'utf8');
      await first.service.close();

      const failing = {
        ...base,
        set: async (): Promise<void> => {
          throw new Error('dpapi down');
        },
      };
      // 重启：不注入 config（走 config.json），用"写入必失败"的存储。
      const second = await startForTest({ dataDir: dir, config: undefined, secretStore: failing });
      try {
        await assert.rejects(
          () => second.service.llm.save({
            baseUrl: 'https://llm.example.com/v1',
            model: 'deepseek-pro',
            reasoningEffort: 'high',
            apiKeyEnv: KEY_ENV,
            apiKey: CANARY,
          }),
          (err: unknown) => {
            const code = (err as { code?: string }).code;
            assert.equal(code, 'EBUILD', `应回 EBUILD，实际 ${String(code)}: ${String(err)}`);
            assert.equal(String(err).includes(CANARY), false, '错误不得含明文 key');
            return true;
          },
        );
        assert.equal(readFileSync(path.join(dir, 'config.json'), 'utf8'), configBefore, 'config.json 不变');
        assert.equal(await base.get(), 'sk-old', '旧密钥必须保留');
        assert.equal(second.service.llm.view().model, 'deepseek-flash');
      } finally {
        await second.service.close();
      }
    } finally {
      scrubEnv();
      cleanupTempDir(dir);
    }
  });
});

describe('热应用：重启保留与密钥安全', () => {
  it('关闭后重启：保存在 config.json 的 LLM 设置仍在；DPAPI 为空时回退 env', async () => {
    const dir = makeTempDir('llm-hot-restart-');
    try {
      const first = await startForTest({ dataDir: dir });
      await first.service.llm.save({
        baseUrl: 'https://llm.example.com/v2', apiKey: CANARY,
        model: 'deepseek-pro',
        reasoningEffort: 'medium',
        apiKeyEnv: KEY_ENV,
      });
      await first.service.close();
      assert.equal(KEY_ENV in process.env, false, 'close() 必须撤销 env 注入');

      // 第二个实例不注入 config：走 loadConfig(config.json) 的真实持久化路径。
      process.env[KEY_ENV] = 'user-exported-key';
      const second = await startForTest({
        dataDir: dir,
        config: undefined,
        secretStore: createMemorySecretStore(),
      });
      try {
        const view = second.service.llm.view();
        assert.equal(view.baseUrl, 'https://llm.example.com/v2');
        assert.equal(view.model, 'deepseek-pro');
        assert.equal(view.reasoningEffort, 'medium');
        assert.equal(view.keySource, 'env', 'DPAPI 为空时应回退 env');
        assert.equal(view.keyConfigured, false);
        const patch = readFileSync(path.join(dir, 'dsh-profile', 'cordis.patch.yml'), 'utf8');
        assert.ok(patch.includes("baseURL: 'https://llm.example.com/v2'"), patch);
        assert.ok(patch.includes("              medium: 'medium'"), patch);
      } finally {
        await second.service.close();
      }
    } finally {
      scrubEnv();
      cleanupTempDir(dir);
    }
  });

  it('密钥不出现在日志、config.json、运行时 profile 与 HTTP 响应里', async () => {
    const secret = createMemorySecretStore('sk-initial');
    const started = await startForTest({ secretStore: secret });
    try {
      await started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-pro',
        reasoningEffort: 'high',
        apiKeyEnv: KEY_ENV,
        apiKey: CANARY,
      });
      const searchResponse = await post(started.service.url, '/api/search', { query: 'q' });
      const surfaces = [
        started.logs.join('\n'),
        readFileSync(path.join(started.dir, 'config.json'), 'utf8'),
        readFileSync(path.join(started.dir, 'dsh-profile', 'cordis.patch.yml'), 'utf8'),
        JSON.stringify(started.service.llm.view()),
        await (await fetch(`${started.service.url}/health`)).text(),
        await searchResponse.text(),
      ];
      for (const text of surfaces) {
        assert.equal(text.includes(CANARY), false, `密钥出现在: ${text.slice(0, 200)}`);
      }
      assert.equal(await secret.get(), CANARY, '密钥应只存在于 SecretStore');
    } finally {
      await stop(started);
      scrubEnv();
    }
  });

  it('密钥存储不可用 + apiKey → EINVALID，配置未改动', async () => {
    const dir = makeTempDir('llm-hot-unavailable-');
    const store = createMemorySecretStore('sk-initial');
    const started = await startForTest({ dataDir: dir, secretStore: store });
    try {
      await started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-flash',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
      });
      const configBefore = readFileSync(path.join(dir, 'config.json'), 'utf8');
      await started.service.close();

      const unavailable = { ...createMemorySecretStore(), available: () => false };
      const second = await startForTest({ dataDir: dir, config: undefined, secretStore: unavailable });
      try {
        await assert.rejects(
          () => second.service.llm.save({
            baseUrl: 'https://llm.example.com/v1',
            model: 'deepseek-pro',
            reasoningEffort: 'high',
            apiKeyEnv: KEY_ENV,
            apiKey: CANARY,
          }),
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'EINVALID');
            assert.equal(String(err).includes(CANARY), false);
            return true;
          },
        );
        assert.equal(readFileSync(path.join(dir, 'config.json'), 'utf8'), configBefore, 'config.json 不得改动');
      } finally {
        await second.service.close();
      }
    } finally {
      scrubEnv();
      cleanupTempDir(dir);
    }
  });

  it('clearKey 撤销注入，但不动用户自己导出的同名变量', async () => {
    process.env[KEY_ENV] = 'user-own-value';
    const started = await startForTest({ secretStore: createMemorySecretStore() });
    try {
      assert.equal(started.service.llm.view().keySource, 'env');
      const result = await started.service.llm.clearKey();
      assert.equal(result.keySource, 'env', '没有 DPAPI 密钥时来源仍是 env');
      assert.equal(process.env[KEY_ENV], 'user-own-value', '用户自己的变量不得被删');
    } finally {
      await stop(started);
      scrubEnv();
    }
  });
});
