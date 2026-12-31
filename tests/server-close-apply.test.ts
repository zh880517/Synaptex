/**
 * T3 Important 回归（I-7 / F-1）：`startService.close()` 期间的 apply 必须被等待或拒绝，
 * 且所有 answer 句柄（含 swap 后的新件）都在 close 返回前释放。
 *
 * 修复前：`settings.dispose()` 只置标记，`close()` 随后立刻 dispose `slot.current()`；
 * 在途事务仍可能 swap 新句柄 → 泄漏或使用已关闭的 index（探针 I-7：dispose 4ms 就返回、swap 在其后）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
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

const KEY_ENV = 'SYNAPTEX_T3FIX_CLOSE_KEY';
const EMPTY_ANSWER: AnswerDigest = { points: [], citations: [], chars: 0, tokensEstimate: 0 };

interface FakeAnswer {
  id: number;
  disposed: boolean;
  waited: number;
}

interface FakeGateway {
  id: number;
  disposed: boolean;
  waited: number;
}

interface Started {
  service: ServiceHandle;
  dir: string;
  answers: FakeAnswer[];
  gateways: FakeGateway[];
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
      }),
      apiKeyEnv: KEY_ENV,
    },
  };
}

async function startForTest(): Promise<Started> {
  const dir = makeTempDir('server-close-apply-');
  const answers: FakeAnswer[] = [];
  const gateways: FakeGateway[] = [];
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore: createMemorySecretStore('sk-initial'),
    createGateway: (): GatewayRunner => {
      const state: FakeGateway = { id: gateways.length + 1, disposed: false, waited: 0 };
      gateways.push(state);
      return {
        async search(query: string): Promise<SearchResponse> {
          return { query, results: [], latencyMs: 1, degraded: false };
        },
        async waitIdle() {
          state.waited += 1;
          return { drained: true, inFlight: 0 };
        },
        async dispose() {
          state.disposed = true;
        },
      };
    },
    createAnswer: () => {
      const state: FakeAnswer = { id: answers.length + 1, disposed: false, waited: 0 };
      answers.push(state);
      return {
        async answer(query: string): Promise<AnswerResult> {
          return { query, answer: EMPTY_ANSWER, results: [], latencyMs: 1, degraded: false };
        },
        async waitIdle() {
          state.waited += 1;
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
  return { service, dir, answers, gateways };
}

async function catchCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

describe('I-7：close 与 settings.apply 的竞态', () => {
  it('close 期间到达的 apply 被等待（在途事务完成并 swap），所有 answer 句柄都被释放', async () => {
    const started = await startForTest();
    try {
      // 第一个事务在 close 之前入队；第二个在 close() 已开始（HTTP close 等待窗口）后入队。
      const first = started.service.settings.apply({ sections: { llm: { model: 'model-a' } } });
      const closed = started.service.close();
      const second = started.service.settings.apply({ sections: { llm: { model: 'model-b' } } });
      await Promise.all([first, second, closed]);

      assert.equal(started.answers.length, 3, '两个事务各自重建一次 answer');
      assert.equal(
        started.answers.filter((answer) => !answer.disposed).length,
        0,
        'close 返回时所有 answer（含 swap 后的新件）都必须已释放',
      );
      assert.equal(
        started.gateways.filter((gateway) => !gateway.disposed).length,
        0,
        'close 返回时所有 Gateway（含 swap 后的新件）都必须已释放',
      );
      assert.ok(started.gateways.every((gateway) => gateway.waited >= 1), '旧 Gateway 必须先排空再释放');
      const saved = JSON.parse(readFileSync(path.join(started.dir, 'config.json'), 'utf8')) as AppConfig;
      assert.equal(saved.llm?.model, 'model-b', '两个事务都落盘（被等待而不是被丢弃）');
      assert.equal(started.service.server.listening, false);
    } finally {
      await started.service.close();
      cleanupTempDir(started.dir);
    }
  });

  it('close 之后到达的 apply / llm.save 一律 EAPPLY（拒绝新事务，不再 swap）', async () => {
    const started = await startForTest();
    try {
      await started.service.close();
      const answersAfterClose = started.answers.length;
      const applyCode = await catchCode(
        started.service.settings.apply({ sections: { llm: { model: 'after-close' } } }),
      );
      assert.equal(applyCode, 'EAPPLY', '关闭后 settings.apply 必须 EAPPLY');
      const saveCode = await catchCode(started.service.llm.save({
        baseUrl: 'https://llm.example.com/v1',
        model: 'after-close',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
      }));
      assert.equal(saveCode, 'EAPPLY', '关闭后 llm.save 必须 EAPPLY');
      assert.equal(started.answers.length, answersAfterClose, '关闭后不得再 swap/构造新 answer');
      assert.equal(KEY_ENV in process.env, false, 'close 必须撤销 env 注入');
    } finally {
      await started.service.close();
      cleanupTempDir(started.dir);
    }
  });
});
