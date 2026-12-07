/**
 * T3 Important 回归（I-1 / I-3 / I-4）：密钥生命周期 + 并发保存。
 *
 * 用**真实 T2 事务引擎**（备份/原子写/FIFO/per-call hooks）+ 真实 `LlmKeyManager`（注入 plain env 对象）
 * + 真实 `LlmCompanion`；build 用记录型替身（记录 build 期间目标 apiKeyEnv 的值）。
 * 每个用例都断言"真实行为"：build 期 env、失败后 env 与注入前逐键一致、config/profile/密钥三者一致。
 *
 * 修复前证据见 `.tmp/m2/reports/t3-fix.md` §2（同场景探针：envAtBuild=undefined / env 残留明文）。
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createSlot } from '../src/settings/hot-apply.js';
import { createLlmKeyManager } from '../src/settings/llm-key.js';
import { ensureRuntimeProfile } from '../src/settings/llm-profile.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { createSettingsService } from '../src/settings/service.js';
import { createLlmCompanion, createLlmSettings } from '../src/settings/llm.js';
import type { SettingsService } from '../src/settings/service.js';
import type { AppConfig, LlmConfig } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const KEY_ENV = 'SYNAPTEX_T3FIX_LIFECYCLE_KEY';
const KEY_ENV_2 = 'SYNAPTEX_T3FIX_LIFECYCLE_KEY_2';
const OLD_KEY = 'sk-lifecycle-old';
const NEW_KEY = 'sk-lifecycle-new';
const USER_VALUE = 'sk-user-exported';

const BASE_LLM: LlmConfig = {
  baseUrl: 'https://llm.example.com/v1',
  model: 'deepseek-flash',
  apiKeyEnv: KEY_ENV,
  api: 'chat-completions',
  reasoningEffort: 'auto',
};

function makeConfig(llm: Partial<LlmConfig> = {}): AppConfig {
  return { ...defaultConfig(), llm: { ...BASE_LLM, ...llm } };
}

interface Handle {
  tag: string;
  config: AppConfig;
  /** build 期间目标 apiKeyEnv 的值（复刻 buildAnswerService 的 `process.env[apiKeyEnv]` 判定）。 */
  envAtBuild: string | undefined;
}

interface Harness {
  dir: string;
  configPath: string;
  env: NodeJS.ProcessEnv;
  secret: ReturnType<typeof createMemorySecretStore>;
  keys: ReturnType<typeof createLlmKeyManager>;
  settings: SettingsService<Handle>;
  llm: ReturnType<typeof createLlmSettings>;
  builds: Handle[];
  current(): Handle;
  cleanup(): void;
}

async function makeHarness(options: {
  secret: ReturnType<typeof createMemorySecretStore>;
  config?: AppConfig;
  env?: NodeJS.ProcessEnv;
  failBuildFor?: string;
}): Promise<Harness> {
  const dir = makeTempDir('llm-lifecycle-');
  const config = options.config ?? makeConfig();
  const env = options.env ?? {};
  const configPath = path.join(dir, 'config.json');
  // 真实初始状态：config.json 已存在（这样"配置无变化"才是真 noop，而不是首建 added llm 段）。
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  // 启动期已存在运行时 profile（热应用回滚依赖"旧文本存在"）。
  await ensureRuntimeProfile({ dataDir: dir, llm: config.llm ?? BASE_LLM });
  const builds: Handle[] = [];
  let current: Handle = { tag: 'initial', config, envAtBuild: undefined };
  const slot = createSlot<Handle>(current);
  const settings = createSettingsService<Handle>({
    configPath,
    dataDir: dir,
    initialConfig: config,
    components: {
      current: () => slot.current(),
      swap: (next) => {
        current = next;
        slot.swap(next);
      },
    },
    build: (next) => {
      if (options.failBuildFor !== undefined && next.llm?.model === options.failBuildFor) {
        throw new Error('build boom（测试注入）');
      }
      const handle: Handle = {
        tag: `v${builds.length + 1}`,
        config: next,
        envAtBuild: env[next.llm?.apiKeyEnv ?? ''],
      };
      builds.push(handle);
      return handle;
    },
    dispose: () => undefined,
    log: () => undefined,
    error: () => undefined,
  });
  const keys = createLlmKeyManager({ secret: options.secret, env });
  const companion = createLlmCompanion({ secret: options.secret, keys, dataDir: dir });
  const llm = createLlmSettings({ settings, secret: options.secret, keys, companion, log: () => undefined });
  return {
    dir,
    configPath,
    env,
    secret: options.secret,
    keys,
    settings,
    llm,
    builds,
    current: () => current,
    cleanup: () => {
      keys.clear();
      cleanupTempDir(dir);
    },
  };
}

function savedConfig(h: Harness): AppConfig {
  return JSON.parse(readFileSync(h.configPath, 'utf8')) as AppConfig;
}

describe('I-1：只改 apiKeyEnv（DPAPI key 保留）时 build 必须看到新变量名', () => {
  it('beforeBuild 把当前 DPAPI key 注入新 apiKeyEnv → build 可用；旧变量名被撤销', async () => {
    const harness = await makeHarness({ secret: createMemorySecretStore(OLD_KEY) });
    try {
      // 模拟启动：旧变量名已注入 DPAPI key。
      await harness.keys.sync(harness.settings.config().llm);
      assert.equal(harness.env[KEY_ENV], OLD_KEY);

      await harness.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'deepseek-pro',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV_2,
      });

      assert.equal(harness.builds.length, 1, '应重建一次');
      assert.equal(
        harness.builds[0]?.envAtBuild,
        OLD_KEY,
        'build 期间必须能在新 apiKeyEnv 下读到 DPAPI key（修复前是 undefined → answer 被关掉）',
      );
      assert.equal(harness.env[KEY_ENV], undefined, '旧变量名不得残留我们注入的值');
      assert.equal(harness.env[KEY_ENV_2], OLD_KEY, '新变量名保留 key');
      assert.equal(savedConfig(harness).llm?.apiKeyEnv, KEY_ENV_2, 'config.json 已保存新变量名');
      assert.equal(harness.llm.view().keySource, 'dpapi');
      assert.equal(harness.keys.source(harness.settings.config().llm), 'dpapi');
    } finally {
      harness.cleanup();
    }
  });

  it('首次带 apiKey 保存（无 DPAPI、无 env）：build 期也已注入待保存 key', async () => {
    const harness = await makeHarness({ secret: createMemorySecretStore() });
    try {
      await harness.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'deepseek-flash',
        reasoningEffort: 'high',
        apiKeyEnv: KEY_ENV,
        apiKey: NEW_KEY,
      });
      assert.equal(harness.builds[0]?.envAtBuild, NEW_KEY, 'build 必须看到本次将保存的 key');
      assert.equal(harness.env[KEY_ENV], NEW_KEY);
      assert.equal(await harness.secret.get(), NEW_KEY);
    } finally {
      harness.cleanup();
    }
  });
});

describe('I-3：env 注入租约——失败后 env 与注入前完全一致', () => {
  it('build 失败（事务落盘前）：env 精确回到注入前（DPAPI 注入态），密钥不变', async () => {
    const secret = createMemorySecretStore(OLD_KEY);
    const env: NodeJS.ProcessEnv = {};
    const harness = await makeHarness({ secret, env, failBuildFor: 'boom-model' });
    try {
      // 模拟启动：DPAPI key 已注入 env。
      await harness.keys.sync(harness.settings.config().llm);
      assert.equal(env[KEY_ENV], OLD_KEY);
      const before = { ...env };
      await assert.rejects(
        () => harness.llm.save({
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
      assert.deepEqual(env, before, '失败后 env 必须与注入前逐键一致（不得残留待保存的明文 key）');
      assert.equal(await secret.get(), OLD_KEY, '旧密钥保留');
      assert.equal(harness.llm.view().keySource, 'dpapi', '失败保存不得把 keySource 变成 env');
    } finally {
      harness.cleanup();
    }
  });

  it('build 失败且注入前用户有自己的 env 值：恢复用户原值（无 DPAPI）', async () => {
    const env: NodeJS.ProcessEnv = { [KEY_ENV]: USER_VALUE };
    const before = { ...env };
    const harness = await makeHarness({ secret: createMemorySecretStore(), env, failBuildFor: 'boom-model' });
    try {
      await assert.rejects(() => harness.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'boom-model',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: NEW_KEY,
      }));
      assert.deepEqual(env, before, '原来有用户值 → 必须恢复原值');
      assert.equal(await harness.secret.get(), undefined, '不得落盘失败保存的 key');
      assert.equal(harness.llm.view().keySource, 'env', '来源应回到用户 env');
    } finally {
      harness.cleanup();
    }
  });

  it('build 失败且注入前变量不存在：失败后必须 delete（不留空串/明文）', async () => {
    const env: NodeJS.ProcessEnv = {};
    const harness = await makeHarness({ secret: createMemorySecretStore(), env, failBuildFor: 'boom-model' });
    try {
      await assert.rejects(() => harness.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'boom-model',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: NEW_KEY,
      }));
      assert.deepEqual(env, {}, '原来没有 → 必须 delete');
    } finally {
      harness.cleanup();
    }
  });

  it('beforePersist 写密钥失败：env 精确还原（用户原值）、config 未写、旧组件仍在', async () => {
    const base = createMemorySecretStore();
    const failing = {
      ...base,
      set: async (): Promise<void> => {
        throw new Error('dpapi down（测试注入）');
      },
    };
    const env: NodeJS.ProcessEnv = { [KEY_ENV]: USER_VALUE };
    const before = { ...env };
    const harness = await makeHarness({ secret: failing, env });
    try {
      const configBefore = readFileSync(harness.configPath, 'utf8');
      await assert.rejects(
        () => harness.llm.save({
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
      assert.deepEqual(env, before, 'beforePersist 失败后 env 必须与注入前一致');
      assert.equal(await base.get(), undefined, '失败保存不得落盘 key');
      assert.equal(readFileSync(harness.configPath, 'utf8'), configBefore, 'config.json 不得改动');
      assert.equal(harness.current().tag, 'initial', '旧组件仍在服务');
    } finally {
      harness.cleanup();
    }
  });

  it('beforePersist 写密钥失败：DPAPI 旧密钥保留（回滚不丢旧值）', async () => {
    const base = createMemorySecretStore(OLD_KEY);
    const failing = {
      ...base,
      set: async (): Promise<void> => {
        throw new Error('dpapi down（测试注入）');
      },
    };
    const harness = await makeHarness({ secret: failing });
    try {
      await harness.keys.sync(harness.settings.config().llm);
      await assert.rejects(() => harness.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: 'deepseek-pro',
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: NEW_KEY,
      }));
      assert.equal(await base.get(), OLD_KEY, '旧密钥必须保留');
      assert.equal(harness.env[KEY_ENV], OLD_KEY, 'env 回到旧密钥（注入前状态）');
    } finally {
      harness.cleanup();
    }
  });

  it('noop 路径写密钥失败：env 不得被修改（noop 不经过 beforeBuild）', async () => {
    const base = createMemorySecretStore(OLD_KEY);
    const failing = {
      ...base,
      set: async (): Promise<void> => {
        throw new Error('dpapi down（测试注入）');
      },
    };
    const env: NodeJS.ProcessEnv = {};
    const harness = await makeHarness({ secret: failing, env, config: makeConfig() });
    try {
      await assert.rejects(() => harness.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: BASE_LLM.model,
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: NEW_KEY,
      }));
      assert.deepEqual(env, {}, 'noop + 写密钥失败不得在 env 留明文');
      assert.equal(await base.get(), OLD_KEY);
    } finally {
      harness.cleanup();
    }
  });
});

describe('I-4：并发 save 的意图隔离（per-call hooks，无全局 state）', () => {
  it('两个并发 save（不同 key/model）：各自 build 看到自己的 key，最终 config/profile/密钥一致', async () => {
    const secret = createMemorySecretStore(OLD_KEY);
    const harness = await makeHarness({ secret });
    try {
      // 同一个 tick 内发起：T2 FIFO 串行执行，但意图必须各归各的。
      const [a, b] = await Promise.all([
        harness.llm.save({
          baseUrl: BASE_LLM.baseUrl,
          model: 'model-a',
          reasoningEffort: 'auto',
          apiKeyEnv: KEY_ENV,
          apiKey: 'key-a',
        }),
        harness.llm.save({
          baseUrl: BASE_LLM.baseUrl,
          model: 'model-b',
          reasoningEffort: 'high',
          apiKeyEnv: KEY_ENV,
          apiKey: 'key-b',
        }),
      ]);
      assert.equal(a.applied, true);
      assert.equal(b.applied, true);
      assert.deepEqual(
        harness.builds.map((build) => build.envAtBuild),
        ['key-a', 'key-b'],
        '每个事务的 build 必须看到自己的 pending key（修复前会被后一个 begin 覆盖）',
      );
      assert.equal(await secret.get(), 'key-b', '最后一次保存的密钥胜出');
      assert.equal(harness.current().config.llm?.model, 'model-b');
      const saved = savedConfig(harness);
      assert.equal(saved.llm?.model, 'model-b');
      const patch = readFileSync(path.join(harness.dir, 'dsh-profile', 'cordis.patch.yml'), 'utf8');
      assert.ok(patch.includes("id: 'model-b'"), `profile 必须与 config 一致:\n${patch}`);
      assert.equal(patch.includes("id: 'model-a'"), false, '不得残留上一次渲染');
      assert.equal(harness.env[KEY_ENV], 'key-b');
    } finally {
      harness.cleanup();
    }
  });

  it('并发「带 key 保存」与「clearKey 意图保存」互不串扰（build 期各自看到自己的意图）', async () => {
    const secret = createMemorySecretStore(OLD_KEY);
    const harness = await makeHarness({ secret });
    try {
      const withKey = harness.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: BASE_LLM.model,
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        apiKey: 'key-a',
        answer: { mode: 'fast' },
      });
      const withClear = harness.llm.save({
        baseUrl: BASE_LLM.baseUrl,
        model: BASE_LLM.model,
        reasoningEffort: 'auto',
        apiKeyEnv: KEY_ENV,
        clearKey: true,
        answer: { mode: 'deep' },
      });
      await Promise.all([withKey, withClear]);
      assert.deepEqual(
        harness.builds.map((build) => build.envAtBuild),
        ['key-a', undefined],
        '带 key 的 build 看到 key-a；clear 意图的 build 看到"无注入 key"',
      );
      // 第二个事务（clear）胜出：密钥被清除，配置保留第二个事务的 answer。
      assert.equal(await secret.get(), undefined, 'clearKey 意图不得被第一个事务的 key 复活');
      assert.equal(savedConfig(harness).answer?.mode, 'deep');
      assert.equal(harness.env[KEY_ENV], undefined, 'clear 后 env 不得残留注入值');
      assert.equal(harness.llm.view().keySource, 'none');
    } finally {
      harness.cleanup();
    }
  });
});
