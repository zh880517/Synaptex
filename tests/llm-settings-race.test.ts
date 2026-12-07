/**
 * T3 独立测试复核：并发与竞态（I-4 / I-7 的服务级接线）。
 *
 * 两件事：
 * 1. `close()` 与在途 LLM 保存：保存阻塞在 `secret.set`（真实事务的 beforePersist）时调用 close，
 *    必须等它完成/被拒绝后再 dispose 句柄；不得出现“已 dispose 的句柄被 swap”，也不得在 close 后新建句柄；
 * 2. 两个并发 save（一个带 key、一个 clear）：最终 config / 运行时 profile / 密钥 / env 四者一致。
 *
 * 全部用真实 `startService` + 真实 T2/T3 事务；HTTP 只打 loopback；临时目录只落 `.tmp/tests`。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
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

const KEY_ENV = 'SYNAPTEX_T3V_RACE_KEY';
const EMPTY_ANSWER: AnswerDigest = { points: [], citations: [], chars: 0, tokensEstimate: 0 };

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

interface FakeAnswer {
  id: number;
  disposed: boolean;
}

interface Started {
  service: ServiceHandle;
  dir: string;
  answers: FakeAnswer[];
  gatewayEnv: Array<string | undefined>;
}

async function startForTest(secretStore: SecretStore): Promise<Started> {
  const dir = makeTempDir('t3v-race-');
  const answers: FakeAnswer[] = [];
  const gatewayEnv: Array<string | undefined> = [];
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore,
    createGateway: (): GatewayRunner => {
      gatewayEnv.push(process.env[KEY_ENV]);
      return {
        async search(query: string): Promise<SearchResponse> {
          return { query, results: [], latencyMs: 1, degraded: false };
        },
      };
    },
    createAnswer: () => {
      const state: FakeAnswer = { id: answers.length + 1, disposed: false };
      answers.push(state);
      return {
        async answer(query: string): Promise<AnswerResult> {
          return { query, answer: EMPTY_ANSWER, results: [], latencyMs: 1, degraded: false };
        },
        async waitIdle() {
          return { drained: true, inFlight: 0 };
        },
        async dispose() {
          state.disposed = true;
        },
      };
    },
    createMemoryTools: () => [],
    log: null,
    info: () => undefined,
    error: () => undefined,
  });
  return { service, dir, answers, gatewayEnv };
}

function savedConfig(dir: string): AppConfig {
  return JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')) as AppConfig;
}

function patchText(dir: string): string {
  return readFileSync(path.join(dir, 'dsh-profile', 'cordis.patch.yml'), 'utf8');
}

function secretSaveSignal(): { store: (base: SecretStore) => SecretStore; reached: Promise<void>; release: () => void } {
  let reached!: () => void;
  const reachedPromise = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = (base: SecretStore): SecretStore => ({
    ...base,
    set: async (value: string): Promise<void> => {
      if (value === 'key-blocked') {
        reached();
        await gate;
      }
      await base.set(value);
    },
  });
  return { store, reached: reachedPromise, release };
}

describe('并发（独立）：close 与在途 LLM 保存', () => {
  it('保存阻塞在 secret.set 时 close：dispose 等到事务完成，所有 answer 句柄释放，close 后不再 swap', async () => {
    const signal = secretSaveSignal();
    const started = await startForTest(signal.store(createMemorySecretStore('sk-old')));
    try {
      const save = started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'model-blocked',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: 'key-blocked',
      });
      await signal.reached; // 事务已进入 beforePersist（在途）
      let closeResolved = false;
      const closing = started.service.close().then(() => {
        closeResolved = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(closeResolved, false, 'close 必须等在途保存结束，不得提前返回');

      signal.release();
      const result = await save;
      assert.equal(result.applied, true, '在途保存应完成而不是被丢弃');
      await closing;

      assert.equal(savedConfig(started.dir).llm?.model, 'model-blocked');
      assert.equal(started.answers.length, 2, '初始 + 热应用各一个 answer 句柄');
      assert.equal(
        started.answers.filter((answer) => !answer.disposed).length,
        0,
        'close 返回时所有 answer（含 swap 后的新件）都必须已 dispose，不得留下已释放又被 swap 的句柄',
      );
      assert.equal(KEY_ENV in process.env, false, 'close 必须撤销 env 注入');
      assert.equal(started.service.server.listening, false);

      const countAfter = started.answers.length;
      await assert.rejects(
        () => started.service.llm.save({
          baseUrl: 'https://llm.example.com/v1',
          model: 'after-close',
          reasoningEffort: 'auto',
          apiKeyEnv: KEY_ENV,
        }),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'EAPPLY');
          return true;
        },
      );
      assert.equal(started.answers.length, countAfter, 'close 后不得再构造/swap 新句柄');
    } finally {
      await started.service.close();
      cleanupTempDir(started.dir);
      delete process.env[KEY_ENV];
    }
  });
});

describe('并发（独立）：带 key 保存与 clear 保存', () => {
  it('最终 config / 运行时 profile / 密钥 / env 四者一致（clear 胜出）', async () => {
    const started = await startForTest(createMemorySecretStore('sk-old'));
    try {
      const withKey = started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'model-with-key',
        reasoningEffort: 'high',
        apiKeyEnv: KEY_ENV,
        apiKey: 'key-a',
      });
      const withClear = started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'model-cleared',
        reasoningEffort: 'medium',
        apiKeyEnv: KEY_ENV,
        clearKey: true,
      });
      const [a, b] = await Promise.all([withKey, withClear]);
      assert.equal(a.applied, true);
      assert.equal(b.applied, true);

      const saved = savedConfig(started.dir);
      assert.equal(saved.llm?.model, 'model-cleared', '最终 config 是 clear 事务');
      assert.equal(saved.llm?.reasoningEffort, 'medium');
      assert.equal(KEY_ENV in process.env, false, 'clear 后 env 不得残留注入');
      assert.equal(started.service.llm.view().keySource, 'none', '密钥已被清除');
      assert.equal(started.service.llm.view().keyConfigured, false);
      // profile 必须与最终 config 完全一致（逐字节，而不是"包含某个 id"）。
      const { renderProfilePatch } = await import('../src/settings/llm-profile.js');
      assert.equal(
        patchText(started.dir),
        renderProfilePatch({ llm: saved.llm as NonNullable<AppConfig['llm']> }),
        '运行时 profile 必须与最终 config 一致（不得停在第一个事务）',
      );
      // build 期 env 序列（跳过启动时那次）：带 key 事务看到 key-a；clear 事务看不到我们注入的 key。
      assert.deepEqual(
        started.gatewayEnv.slice(1),
        ['key-a', undefined],
        `build 期 env 序列: ${JSON.stringify(started.gatewayEnv)}`,
      );
    } finally {
      await started.service.close();
      cleanupTempDir(started.dir);
      delete process.env[KEY_ENV];
    }
  });
});
