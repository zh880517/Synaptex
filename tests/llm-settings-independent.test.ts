import { createWorkspaceRuntime } from '../src/workspace/runtime.js';
/**
 * T3 独立测试复核（I-1…I-8）：不采信开发/修复报告的探针，自己构造场景。
 *
 * 与开发侧回归用例的差异：
 * - `build` 走**真实** `assembleComponents` + `buildAnswerService`（不是记录型替身），
 *   因此 I-1 断言的是"真实 AnswerService 是否被建成 undefined"，而不是复刻 env 判定；
 * - I-2 走**真实** `llm.clearKey()`（刷新回答能力），再让既有 verifier 真实发请求；
 * - I-3 断言 `process.env` 逐键一致（开发用例用注入的 env 对象）；
 * - I-4 额外覆盖"非 LLM apply 不得消费在途 LLM 保存的意图"与"慢 build 期间第二次 save 排队"；
 * - I-7 在 dispose 窗口内验证 swap 一定发生在 dispose 返回之前、且旧句柄已 dispose。
 *
 * 所有临时目录只经 `tests/helpers/tmp.ts`；不写用户目录、不触网（gateway 为替身）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { nodeFileOps } from '../src/settings/config-store.js';
import type { FileOps } from '../src/settings/types.js';
import { createSlot } from '../src/settings/hot-apply.js';
import { createLlmKeyManager } from '../src/settings/llm-key.js';
import type { LlmKeyManager } from '../src/settings/llm-key.js';
import {
  ensureRuntimeProfile,
  readProfilePatchText,
  renderProfilePatch,
  runtimeProfilePaths,
} from '../src/settings/llm-profile.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import type { SecretStore } from '../src/settings/llm-secret-store.js';
import { createSettingsService } from '../src/settings/service.js';
import type { SettingsService } from '../src/settings/service.js';
import { createLlmCompanion, createLlmSettings } from '../src/settings/llm.js';
import type { LlmSettings } from '../src/settings/llm.js';
import { assembleComponents } from '../src/service/assemble.js';
import type { ServiceHandles } from '../src/service/assemble.js';
import type {
  AnswerConfig,
  AppConfig,
  GatewayRunner,
  KbSection,
  LlmConfig,
  SectionStore,
} from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const KEY_ENV = 'SYNAPTEX_T3V_KEY';
const KEY_ENV_2 = 'SYNAPTEX_T3V_KEY_2';
const OLD_KEY = 'sk-t3v-old';
const NEW_KEY = 'sk-t3v-new';

const BASE_LLM: LlmConfig = {
  baseUrl: 'https://llm.example.com/v1',
  model: 'deepseek-flash',
  apiKeyEnv: KEY_ENV,
  api: 'chat-completions',
  reasoningEffort: 'auto',
};

const SECTIONS: SectionStore = {
  getSections: (uri: string): KbSection[] => [
    { uri, heading: 'H', level: 2, text: '正文内容，直接支持结论。' },
  ],
};

const GATEWAY: GatewayRunner = {
  async search() {
    throw new Error('unused');
  },
};

function makeConfig(llm: Partial<LlmConfig> = {}, answer: Partial<AnswerConfig> = {}): AppConfig {
  const base = defaultConfig();
  return {
    ...base,
    llm: { ...BASE_LLM, ...llm },
    answer: { ...(base.answer as AnswerConfig), citationCheck: 'strict', timeoutMs: 5_000, ...answer },
  };
}

interface BuildRecord {
  at: number;
  model: string | undefined;
  apiKeyEnv: string | undefined;
  envValue: string | undefined;
}

interface Harness {
  dir: string;
  configPath: string;
  settings: SettingsService<ServiceHandles>;
  llm: LlmSettings;
  keys: LlmKeyManager;
  secret: SecretStore;
  slot: ReturnType<typeof createSlot<ServiceHandles>>;
  builds: BuildRecord[];
  disposedModels: string[];
  current(): ServiceHandles;
  cleanup(): void;
}

interface HarnessOptions {
  llm?: Partial<LlmConfig>;
  answer?: Partial<AnswerConfig>;
  secret?: SecretStore;
  /** 启动期先 `keys.sync`（模拟生产 startService 的顺序：先注入 DPAPI key，再 assemble）。 */
  syncKeys?: boolean;
  /** 每个 build 的门（阻塞用）；抛错 = 模拟 build 失败。 */
  gate?: (next: AppConfig) => Promise<void> | void;
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = makeTempDir('t3v-');
  const config = makeConfig(options.llm ?? {}, options.answer ?? {});
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  const llm = config.llm as LlmConfig;
  // 生产启动顺序：先渲染运行时 profile，再构造组件。
  await ensureRuntimeProfile({ dataDir: dir, llm });

  const secret = options.secret ?? createMemorySecretStore();
  const keys = createLlmKeyManager({ secret });
  if (options.syncKeys === true) await keys.sync(llm);

  const deps = {
    dataDir: dir,
    sections: SECTIONS,
    error: () => undefined,
    profileDir: runtimeProfilePaths(dir).dir,
    createGateway: (): GatewayRunner => GATEWAY,
    createMemoryTools: (): [] => [],
  };
  const builds: BuildRecord[] = [];
  const disposedModels: string[] = [];
  const slot = createSlot<ServiceHandles>(assembleComponents(config, deps));
  const settings = createSettingsService<ServiceHandles>({
    configPath,
    dataDir: dir,
    initialConfig: config,
    components: slot,
    build: async (next) => {
      builds.push({
        at: Date.now(),
        model: next.llm?.model,
        apiKeyEnv: next.llm?.apiKeyEnv,
        envValue: next.llm === undefined ? undefined : process.env[next.llm.apiKeyEnv],
      });
      if (options.gate !== undefined) await options.gate(next);
      return assembleComponents(next, deps);
    },
    dispose: (previous) => {
      disposedModels.push(previous.config.llm?.model ?? '(none)');
    },
    log: () => undefined,
    error: () => undefined,
  });
  const companion = createLlmCompanion({ secret, keys, dataDir: dir });
  const llmSettings = createLlmSettings({
    settings,
    secret,
    keys,
    companion,
    log: () => undefined,
  });
  return {
    dir,
    configPath,
    settings,
    llm: llmSettings,
    keys,
    secret,
    slot,
    builds,
    disposedModels,
    current: () => slot.current(),
    cleanup: () => {
      keys.clear();
      cleanupTempDir(dir);
    },
  };
}

function savedLlm(h: Harness): LlmConfig {
  const doc = JSON.parse(readFileSync(h.configPath, 'utf8')) as AppConfig;
  return doc.llm as LlmConfig;
}

function patchText(h: Harness): string {
  return readFileSync(runtimeProfilePaths(h.dir).patchPath, 'utf8');
}

/** 一次性信号：`fire()` 后 `promise` 结算。 */
function deferred(): { promise: Promise<void>; fire: () => void } {
  let fire: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { promise, fire };
}

const ENV_NAMES = [KEY_ENV, KEY_ENV_2];

function scrubProcessEnv(): void {
  for (const name of ENV_NAMES) delete process.env[name];
}

describe('I-1（独立）：只改 apiKeyEnv 时真实 buildAnswerService 不得关闭 answer', () => {
  it('DPAPI 已有 key：build 期在新变量名下读到 key，answer 仍存在；旧变量名被撤销', async () => {
    scrubProcessEnv();
    const h = await makeHarness({ secret: createMemorySecretStore(OLD_KEY), syncKeys: true });
    try {
      assert.equal(process.env[KEY_ENV], OLD_KEY, '启动期应把 DPAPI key 注入当前 apiKeyEnv');
      assert.notEqual(h.current().answer, undefined, '初始 answer 应可用（有 key）');
      const before = h.current().answer;

      await h.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'deepseek-pro',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV_2,
      });

      assert.equal(h.builds.length, 1, '配置变化应重建一次');
      assert.equal(h.builds[0]?.apiKeyEnv, KEY_ENV_2);
      assert.equal(h.builds[0]?.envValue, OLD_KEY, 'build 期必须能在新 apiKeyEnv 下读到 DPAPI key');
      assert.notEqual(h.current().answer, undefined, 'I-1：只改 apiKeyEnv 后 answer 不得被建成 undefined');
      assert.notEqual(h.current().answer, before, '应换成一个新 AnswerService 实例');
      assert.equal(process.env[KEY_ENV], undefined, '旧变量名不得残留我们注入的值');
      assert.equal(process.env[KEY_ENV_2], OLD_KEY, '新变量名应持有 DPAPI key');
      assert.equal(savedLlm(h).apiKeyEnv, KEY_ENV_2, 'config.json 已保存新变量名');
      assert.equal(h.llm.view().keySource, 'dpapi');
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });

  it('首次带 apiKey 保存（无 DPAPI/env）：build 期已注入待保存 key，answer 被构造出来', async () => {
    scrubProcessEnv();
    const h = await makeHarness({ secret: createMemorySecretStore() });
    try {
      assert.equal(h.current().answer, undefined, '无 key 时 answer 关闭（/api/answer 503）');
      await h.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: BASE_LLM.model,
        reasoningEffort: 'high',
        apiKeyEnv: KEY_ENV,
        apiKey: NEW_KEY,
      });
      assert.equal(h.builds[0]?.envValue, NEW_KEY, 'build 必须看到本次将保存的 key');
      assert.notEqual(h.current().answer, undefined, '首次保存后 answer 必须可用');
      assert.equal(await h.secret.get(), NEW_KEY);
      assert.equal(process.env[KEY_ENV], NEW_KEY);
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });
});

describe('I-2（独立）：真实 clearKey() 后既有 strict verifier 不再发请求', () => {
  it('clearKey 重新判断 answer，但 verifier 惰性读 env → 第二次 verify 零请求', async () => {
    scrubProcessEnv();
    const h = await makeHarness({
      secret: createMemorySecretStore(OLD_KEY),
      syncKeys: true,
      answer: { citationCheck: 'strict' },
    });
    try {
      const answer = h.current().answer as unknown as { verifier?: { verify: Function; fetchImpl: typeof fetch } };
      assert.ok(answer.verifier, 'strict 必须构造 verifier');
      const captured: Array<{ url: string; authorization: string | undefined }> = [];
      const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string> | undefined;
        captured.push({ url: String(url), authorization: headers?.authorization });
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"supported":[1]}' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      answer.verifier.fetchImpl = fakeFetch;

      const digest = {
        points: [{ text: '结论一', citations: ['viking://resources/x#H'] }],
        citations: ['viking://resources/x#H'],
        chars: 3,
        tokensEstimate: 2,
      };
      const first = await answer.verifier.verify(digest, SECTIONS);
      assert.equal(first.points.length, 1, '有 key 时应正常校验');
      assert.deepEqual(captured.map((c) => c.authorization), [`Bearer ${OLD_KEY}`]);

      const result = await h.llm.clearKey();
      assert.equal(result.noop, false);
      assert.equal(h.builds.length, 1);
      assert.equal(h.current().answer, undefined);
      assert.equal(await h.secret.get(), undefined, 'DPAPI 密钥已清除');
      assert.equal(KEY_ENV in process.env, false, 'env 注入已撤销');
      assert.equal(h.llm.view().keySource, 'none');

      const second = await answer.verifier.verify(digest, SECTIONS);
      assert.equal(captured.length, 1, 'I-2：clearKey 后 verifier 不得再发请求（旧 key 立即失效）');
      assert.deepEqual(second, digest, '无 key 时原样返回答案（不误删）');
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });
});

describe('I-3（独立）：失败保存后 process.env 与失败前逐键一致', () => {
  it('build 失败：用户原有的同名 env 值被恢复（不是删除、不是留明文）', async () => {
    scrubProcessEnv();
    process.env[KEY_ENV] = 'sk-user-owned';
    const before = { ...process.env };
    const h = await makeHarness({
      gate: (next) => {
        if (next.llm?.model === 'boom-model') throw new Error('build boom（独立用例注入）');
      },
    });
    try {
      const configBefore = readFileSync(h.configPath, 'utf8');
      await assert.rejects(
        () => h.llm.save({
          baseUrl: BASE_LLM.baseUrl,
          model: 'boom-model',
          reasoningEffort: 'auto',
          apiKeyEnv: KEY_ENV,
          apiKey: NEW_KEY,
        }),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'EBUILD');
          assert.equal(String(err).includes(NEW_KEY), false, '错误不得含明文 key');
          return true;
        },
      );
      assert.deepEqual({ ...process.env }, before, '失败后 process.env 必须与失败前逐键一致');
      assert.equal(await h.secret.get(), undefined, '失败保存不得落盘密钥');
      assert.equal(readFileSync(h.configPath, 'utf8'), configBefore, 'config.json 不得改动');
      assert.equal(h.current().config.llm?.model, 'deepseek-flash', '旧句柄仍在服务');
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });

  it('build 失败且注入前变量不存在：失败后必须 delete（`in` 为 false）', async () => {
    scrubProcessEnv();
    const before = { ...process.env };
    const h = await makeHarness({
      gate: (next) => {
        if (next.llm?.model === 'boom-model') throw new Error('build boom（独立用例注入）');
      },
    });
    try {
      await assert.rejects(() => h.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'boom-model',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: NEW_KEY,
      }));
      assert.equal(KEY_ENV in process.env, false, '原不存在 → 必须 delete，不得留空串/明文');
      assert.deepEqual({ ...process.env }, before);
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });

  it('beforePersist 写密钥失败：env 恢复到旧 DPAPI key，config 字节不变、旧 answer 保留', async () => {
    scrubProcessEnv();
    const base = createMemorySecretStore(OLD_KEY);
    const failing: SecretStore = {
      ...base,
      set: async (value: string): Promise<void> => {
        if (value === NEW_KEY) throw new Error('dpapi down（独立用例注入）');
        await base.set(value);
      },
    };
    const h = await makeHarness({ secret: failing, syncKeys: true });
    try {
      assert.equal(process.env[KEY_ENV], OLD_KEY);
      const configBefore = readFileSync(h.configPath, 'utf8');
      const liveAnswer = h.current().answer;
      await assert.rejects(
        () => h.llm.save({
          baseUrl: BASE_LLM.baseUrl,
          model: 'deepseek-pro',
          reasoningEffort: 'auto',
          apiKeyEnv: KEY_ENV,
          apiKey: NEW_KEY,
        }),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'EBUILD');
          return true;
        },
      );
      assert.equal(process.env[KEY_ENV], OLD_KEY, 'env 必须回到旧 DPAPI key（注入前状态）');
      assert.equal(await base.get(), OLD_KEY, '旧密钥保留');
      assert.equal(readFileSync(h.configPath, 'utf8'), configBefore, 'config.json 不得改动');
      assert.equal(h.current().answer, liveAnswer, 'build 成功但未写盘 → 不得 swap');
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });
});

describe('I-4（独立）：并发保存的意图隔离与排队', () => {
  it('两个并发 save（不同 apiKeyEnv + key/model）：各自 build 看到自己的 key，最终三者一致', async () => {
    scrubProcessEnv();
    const h = await makeHarness({ secret: createMemorySecretStore(OLD_KEY) });
    try {
      const [a, b] = await Promise.all([
        h.llm.save({
          baseUrl: BASE_LLM.baseUrl,
          model: 'model-a',
          reasoningEffort: 'auto',
          apiKeyEnv: KEY_ENV,
          apiKey: 'key-a',
        }),
        h.llm.save({
          baseUrl: BASE_LLM.baseUrl,
          model: 'model-b',
          reasoningEffort: 'high',
          apiKeyEnv: KEY_ENV_2,
          apiKey: 'key-b',
        }),
      ]);
      assert.equal(a.applied, true);
      assert.equal(b.applied, true);
      assert.deepEqual(h.builds.map((build) => build.envValue), ['key-a', 'key-b'], '每个事务的 build 必须看到自己的 pending key');
      assert.equal(savedLlm(h).model, 'model-b');
      assert.equal(savedLlm(h).apiKeyEnv, KEY_ENV_2);
      assert.equal(await h.secret.get(), 'key-b');
      assert.equal(process.env[KEY_ENV], undefined, '第一个事务的变量名必须被撤销');
      assert.equal(process.env[KEY_ENV_2], 'key-b');
      assert.equal(h.current().config.llm?.model, 'model-b');
      // profile 必须与最终配置逐字节一致（不是"包含"这种弱断言）。
      assert.equal(patchText(h), renderProfilePatch({ llm: savedLlm(h) }));
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });

  it('非 LLM apply 不得消费在途 LLM 保存的意图（旧实现的全局 beforePersist 会写密钥/profile）', async () => {
    scrubProcessEnv();
    const firstBuild = deferred();
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseLlm: () => void = () => undefined;
    const llmGate = new Promise<void>((resolve) => {
      releaseLlm = resolve;
    });
    const h = await makeHarness({
      secret: createMemorySecretStore(),
      gate: async (next) => {
        if (next.gateway?.topK === 23) {
          firstBuild.fire();
          await firstGate;
        }
        if (next.llm?.model === 'model-llm') await llmGate;
      },
    });
    try {
      // 1) 先让一个**非 LLM** apply 进入 build 并阻塞。
      const nonLlm = h.settings.apply({ sections: { gateway: { topK: 23 } } });
      await firstBuild.promise;
      // 2) 此时发起带 key 的 LLM save：begin() 已执行，但它的 apply 排在 non-LLM 之后。
      const save = h.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'model-llm',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: 'key-llm',
      });
      // 3) 放行 non-LLM apply：旧实现会在这里消费 LLM 意图（写密钥/profile）。
      releaseFirst();
      await nonLlm;
      assert.equal(await h.secret.has(), false, '非 LLM apply 不得写入在途 LLM 保存的密钥');
      assert.equal(h.builds[0]?.envValue, undefined, '非 LLM apply 的 build 不得看到在途 LLM 的 key');
      assert.equal(
        readFileSync(runtimeProfilePaths(h.dir).patchPath, 'utf8'),
        renderProfilePatch({ llm: BASE_LLM }),
        '非 LLM apply 不得改动运行时 profile',
      );
      // 4) 放行 LLM save：它自己的事务照常写密钥并重建。
      releaseLlm();
      await save;
      assert.equal(await h.secret.get(), 'key-llm');
      assert.equal(savedLlm(h).model, 'model-llm');
      assert.ok(h.builds.some((build) => build.model === 'model-llm' && build.envValue === 'key-llm'));
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });

  it('慢 build 期间第二次 save 排队：build 不重叠、第二次 build 在第一次结束后开始，最终写第二次', async () => {
    scrubProcessEnv();
    const started = deferred();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const h = await makeHarness({
      secret: createMemorySecretStore(OLD_KEY),
      gate: async (next) => {
        if (next.llm?.model === 'model-slow' && first) {
          first = false;
          started.fire();
          await gate;
        }
      },
    });
    try {
      const slow = h.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'model-slow',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: 'key-slow',
      });
      await started.promise;
      const fast = h.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'model-fast',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: 'key-fast',
      });
      // 第一次 build 未放行时，第二次不得进入 build。
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(h.builds.length, 1, '第二次 save 必须在 FIFO 中排队，不得与第一次 build 重叠');
      release();
      const [slowResult, fastResult] = await Promise.all([slow, fast]);
      assert.equal(slowResult.applied, true);
      assert.equal(fastResult.applied, true);
      assert.equal(h.builds.length, 2);
      assert.ok((h.builds[1]?.at ?? 0) >= (h.builds[0]?.at ?? 0), '第二次 build 不得早于第一次');
      assert.equal(savedLlm(h).model, 'model-fast', '最终配置是第二次保存');
      assert.equal(await h.secret.get(), 'key-fast');
      assert.equal(process.env[KEY_ENV], 'key-fast');
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });
});

describe('I-5（独立）：坏标量保存被拒且零落盘；渲染白名单', () => {
  it('save(baseUrl 含换行) → EINVALID，config/profile 字节不变，且未进入 build', async () => {
    scrubProcessEnv();
    const h = await makeHarness({ secret: createMemorySecretStore(OLD_KEY), syncKeys: true });
    try {
      const configBefore = readFileSync(h.configPath, 'utf8');
      const patchBefore = patchText(h);
      await assert.rejects(
        () => h.llm.save({
          baseUrl: 'https://llm.example.com/v1\nfoo: bar',
          model: BASE_LLM.model,
          reasoningEffort: 'auto',
          apiKeyEnv: KEY_ENV,
        }),
        (err: unknown) => {
          const e = err as { code?: string; fields?: Array<{ path: string }> };
          assert.equal(e.code, 'EINVALID');
          assert.equal(e.fields?.[0]?.path, 'llm.baseUrl');
          assert.equal(String(err).includes('foo: bar'), false, '错误不得回显坏值');
          return true;
        },
      );
      assert.equal(readFileSync(h.configPath, 'utf8'), configBefore, 'config.json 字节不变');
      assert.equal(patchText(h), patchBefore, '运行时 profile 字节不变');
      assert.equal(h.builds.length, 0, '校验失败不得进入 build');
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });

  it('save(apiKeyEnv 含换行) → EINVALID，且不落盘', async () => {
    scrubProcessEnv();
    const h = await makeHarness({ secret: createMemorySecretStore(OLD_KEY), syncKeys: true });
    try {
      const configBefore = readFileSync(h.configPath, 'utf8');
      await assert.rejects(
        () => h.llm.save({
          baseUrl: BASE_LLM.baseUrl,
          model: BASE_LLM.model,
          reasoningEffort: 'auto',
          apiKeyEnv: 'A\nB',
        }),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'EINVALID');
          return true;
        },
      );
      assert.equal(readFileSync(h.configPath, 'utf8'), configBefore);
      assert.equal(h.builds.length, 0);
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });

  it('ensureRuntimeProfile 对控制字符 apiKeyEnv 拒绝且不创建 profile 目录', async () => {
    const dir = makeTempDir('t3v-profile-bad-');
    try {
      await assert.rejects(
        () => ensureRuntimeProfile({ dataDir: dir, llm: { ...BASE_LLM, apiKeyEnv: 'A\u0000B' } }),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'EINVALID');
          return true;
        },
      );
      assert.equal(readProfilePatchText(dir), undefined, '拒绝时不得写出 patch');
      assert.equal(
        (await import('node:fs')).existsSync(runtimeProfilePaths(dir).dir),
        false,
        '拒绝时不得创建 profile 目录（校验先于 mkdir）',
      );
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('profile 写入失败（原子写 open 抛 EIO）→ EWRITE，旧 patch 不变、无 tmp 残留', async () => {
    const dir = makeTempDir('t3v-profile-writefail-');
    try {
      await ensureRuntimeProfile({ dataDir: dir, llm: BASE_LLM });
      const patchPath = runtimeProfilePaths(dir).patchPath;
      const before = readFileSync(patchPath, 'utf8');
      const failingFs: FileOps = {
        ...nodeFileOps,
        open: (file, flags, mode) => {
          // 原子写先以 'wx' 打开同目录临时文件；这里只让"写临时文件"失败。
          if (flags === 'wx') {
            const err = new Error(`EIO: injected write failure (${path.basename(file)})`) as NodeJS.ErrnoException;
            err.code = 'EIO';
            throw err;
          }
          return nodeFileOps.open(file, flags, mode);
        },
      };
      await assert.rejects(
        () => ensureRuntimeProfile({ dataDir: dir, llm: { ...BASE_LLM, model: 'deepseek-pro' }, fs: failingFs }),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'EWRITE');
          return true;
        },
      );
      assert.equal(readFileSync(patchPath, 'utf8'), before, '写失败不得破坏旧 patch（原子替换语义）');
      assert.deepEqual(
        readdirSync(path.dirname(patchPath)).filter((name) => name.startsWith('.tmp-config-')),
        [],
        '写失败不得留下临时文件',
      );
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('渲染白名单：LLM 配置里的未知键不得进入 YAML', () => {
    const text = renderProfilePatch({
      llm: { ...BASE_LLM, temperature: 0.7, provider: 'evil' } as unknown as LlmConfig,
    });
    assert.equal(text.includes('temperature'), false, '未知键不得进入 profile');
    assert.equal(text.includes('evil'), false, '未知 provider 不得进入 profile');
    assert.ok(text.includes("      litllm:"), 'provider id 固定为 litllm');
    assert.ok(text.includes("        api: 'openai-completions'"), 'api 固定映射');
  });
});

describe('I-7（独立）：dispose 等待在途保存，swap 在返回前完成且旧句柄已释放', () => {
  it('dispose 期间新 apply 被 EAPPLY；放行 build 后 swap → dispose 才返回；旧句柄 dispose 恰好一次', async () => {
    scrubProcessEnv();
    const started = deferred();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await makeHarness({
      secret: createMemorySecretStore(OLD_KEY),
      syncKeys: true,
      gate: async (next) => {
        if (next.llm?.model === 'model-slow') {
          started.fire();
          await gate;
        }
      },
    });
    try {
      const initial = h.current();
      const save = h.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'model-slow',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
      });
      await started.promise;
      let disposedResolved = false;
      const disposed = h.settings.dispose().then(() => {
        disposedResolved = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(disposedResolved, false, 'dispose 必须等 build 结束，不得提前返回');
      await assert.rejects(
        () => h.settings.apply({ sections: { gateway: { topK: 42 } } }),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'EAPPLY');
          return true;
        },
      );
      // dispose 等待期间仍不得 swap。
      assert.equal(h.current(), initial, 'dispose 等待期间不得 swap 新句柄');
      release();
      await save;
      await disposed;
      assert.notEqual(h.current(), initial, 'swap 必须发生在 dispose 返回之前');
      assert.equal(h.current().config.llm?.model, 'model-slow');
      assert.deepEqual(h.disposedModels, ['deepseek-flash'], '被换下的旧句柄必须 dispose 且只 dispose 一次');
      // dispose 之后不得再 swap。
      const after = h.current();
      await assert.rejects(
        () => h.settings.apply({ sections: { gateway: { topK: 43 } } }),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, 'EAPPLY');
          return true;
        },
      );
      assert.equal(h.current(), after, 'dispose 之后不得再 swap');
    } finally {
      h.cleanup();
      scrubProcessEnv();
    }
  });
});

describe('I-8（独立）：isStrictlyInside 行为边界', () => {
  it('root 本身/父目录/前缀兄弟目录/.. 逃逸为 false；嵌套与 `.` 段为 true', async () => {
    const { isStrictlyInside } = await import('../src/settings/config-store.js');
    const root = path.join('D:', 'repo', '.tmp', 'guard-root');
    assert.equal(isStrictlyInside(root, path.join(root, 'a.json')), true);
    assert.equal(isStrictlyInside(root, path.join(root, 'nested', 'deep', 'a.bin')), true);
    assert.equal(isStrictlyInside(root, root), false, 'root 本身不算严格位于之下');
    assert.equal(isStrictlyInside(root, path.dirname(root)), false, '父目录不算');
    assert.equal(isStrictlyInside(root, `${root}-sibling${path.sep}a.json`), false, '同前缀兄弟目录不算');
    assert.equal(isStrictlyInside(root, path.join(root, '..', 'escape')), false);
    assert.equal(isStrictlyInside(root, path.join(root, 'a', '..', '..', 'escape')), false);
    assert.equal(isStrictlyInside(root, path.join(root, '.', 'a.json')), true, '. 段归一后仍在内部');
  });

  it('Windows：盘符大小写与尾分隔符按同一路径处理', { skip: process.platform !== 'win32' }, async () => {
    const { isStrictlyInside } = await import('../src/settings/config-store.js');
    assert.equal(isStrictlyInside('C:\\Repo\\Temp\\Root', 'c:\\repo\\temp\\root\\a.json'), true);
    assert.equal(isStrictlyInside('C:\\Repo\\Temp\\Root\\', 'C:\\Repo\\Temp\\Root\\a.json'), true);
    assert.equal(isStrictlyInside('C:\\Repo\\Temp\\Root', 'C:\\Repo\\Temp\\Root2\\a.json'), false);
  });
});

it('key-only save enables an indexed runtime without rewriting config', async () => {
  scrubProcessEnv();
  const h = await makeHarness();
  try {
    const before = readFileSync(h.configPath, 'utf8');
    assert.equal(h.current().answer, undefined);
    await h.llm.save({ ...BASE_LLM, reasoningEffort: 'auto', apiKey: NEW_KEY });
    assert.ok(h.current().answer);
    assert.equal(readFileSync(h.configPath, 'utf8'), before);
  } finally { h.cleanup(); scrubProcessEnv(); }
});

it('without an index the workspace DSH path is independent from HTTP answers', async () => {
  const dir = makeTempDir('code-only-');
  scrubProcessEnv();
  process.env[KEY_ENV] = NEW_KEY;
  try {
    const handles = assembleComponents(makeConfig(), {
      dataDir: dir, profileDir: runtimeProfilePaths(dir).dir, sections: undefined, error: () => {},
      workspace: createWorkspaceRuntime({ dataDir: dir }), createGateway: () => GATEWAY, createMemoryTools: () => [],
    });
    assert.equal(handles.answer, undefined);
    assert.ok(handles.workspaceOnly);
    assert.equal(handles.workspaceAnswer, handles.workspaceOnly);
    await handles.workspaceOnly.dispose?.();
  } finally { scrubProcessEnv(); cleanupTempDir(dir); }
});
