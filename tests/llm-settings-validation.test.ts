/**
 * T3 Important 回归（I-5）：控制字符/首尾空白必须在**保存前**被拒绝，且渲染路径每次产出都过
 * `dsh-llm-pi-ai` 的 `Config()` 校验（见 llm-settings-profile.test.ts 的专项用例）。
 *
 * 修复前：`parseConfig` 只 `requireString`（会 trim），`model: "x'\nfoo: bar"` 保存成功、YAML 被
 * 换行打断，首次 DSH boot 才失败且无回滚（探针 I-5：parseConfig accepted / patch 写出 true）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ConfigValidationError, defaultConfig, parseConfig } from '../src/config.js';
import { createSlot } from '../src/settings/hot-apply.js';
import { createLlmKeyManager } from '../src/settings/llm-key.js';
import { ensureRuntimeProfile, runtimeProfilePaths } from '../src/settings/llm-profile.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { createSettingsService } from '../src/settings/service.js';
import { createLlmCompanion, createLlmSettings } from '../src/settings/llm.js';
import type { SettingsError } from '../src/settings/index.js';
import type { AppConfig, LlmConfig } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const KEY_ENV = 'SYNAPTEX_T3FIX_VALIDATION_KEY';

const BASE_LLM: LlmConfig = {
  baseUrl: 'https://llm.example.com/v1',
  model: 'deepseek-flash',
  apiKeyEnv: KEY_ENV,
  api: 'chat-completions',
  reasoningEffort: 'auto',
};

function configWith(llm: Partial<LlmConfig>): AppConfig {
  return { ...defaultConfig(), llm: { ...BASE_LLM, ...llm } };
}

function expectInvalid(run: () => unknown, field: string): void {
  assert.throws(run, (err: unknown) => {
    assert.ok(err instanceof ConfigValidationError, `应为 ConfigValidationError: ${String(err)}`);
    assert.equal(err.path, field, `字段路径应为 ${field}`);
    assert.match(err.message, /控制字符|首尾空白/);
    return true;
  });
}

describe('I-5②：parseConfig 拒绝 llm 标量的控制字符与首尾空白', () => {
  it('model：换行/制表符/NUL/DEL/首尾空白全部拒绝', () => {
    for (const model of [
      "deepseek-flash'\nfoo: bar",
      'deepseek-flash\n',
      '\ndeepseek-flash',
      'deepseek\tflash',
      'deepseek\u0000flash',
      'deepseek\u007fflash',
      ' deepseek-flash',
      'deepseek-flash ',
    ]) {
      expectInvalid(() => parseConfig({ llm: { ...BASE_LLM, model } }), 'llm.model');
    }
  });

  it('baseUrl / apiKeyEnv 同样拒绝；错误消息不回显原值（只给字段名）', () => {
    expectInvalid(() => parseConfig({ llm: { ...BASE_LLM, baseUrl: 'https://llm.example.com/v1\nfoo: bar' } }), 'llm.baseUrl');
    expectInvalid(() => parseConfig({ llm: { ...BASE_LLM, baseUrl: ' https://llm.example.com/v1 ' } }), 'llm.baseUrl');
    expectInvalid(() => parseConfig({ llm: { ...BASE_LLM, apiKeyEnv: 'LITLLM_API_KEY\n' } }), 'llm.apiKeyEnv');
    expectInvalid(() => parseConfig({ llm: { ...BASE_LLM, apiKeyEnv: ' LITLLM_API_KEY' } }), 'llm.apiKeyEnv');

    try {
      parseConfig({ llm: { ...BASE_LLM, model: 'canary\nvalue' } });
      assert.fail('应抛错');
    } catch (err) {
      assert.equal(String(err).includes('canary'), false, '错误消息不得回显配置值');
    }
  });

  it('正常值仍被接受（含空格/引号/URL 查询串这种合法字符）', () => {
    const config = parseConfig({
      llm: {
        ...BASE_LLM,
        model: 'deep seek',
        baseUrl: "https://gw.example.com/v1?a='b' c",
        apiKeyEnv: 'MY_KEY_2',
      },
    });
    assert.equal(config.llm?.model, 'deep seek');
    assert.equal(config.llm?.baseUrl, "https://gw.example.com/v1?a='b' c");
    // 默认配置也必须能过（不引入回归）。
    assert.equal(parseConfig({}).llm?.model, 'deepseek-flash');
  });
});

describe('I-5①：坏设置保存被拒绝且不落任何文件', () => {
  interface ValidationHarness {
    dir: string;
    configPath: string;
    builds(): number;
    llm: ReturnType<typeof createLlmSettings>;
    cleanup(): void;
  }

  async function makeHarness(): Promise<ValidationHarness> {
    const dir = makeTempDir('llm-validation-');
    const config = configWith({});
    const configPath = path.join(dir, 'config.json');
    writeFileSync(configPath, `${JSON.stringify({ llm: config.llm }, null, 2)}\n`, 'utf8');
    await ensureRuntimeProfile({ dataDir: dir, llm: config.llm ?? BASE_LLM });
    let builds = 0;
    const slot = createSlot<{ tag: string }>({ tag: 'initial' });
    const settings = createSettingsService<{ tag: string }>({
      configPath,
      dataDir: dir,
      initialConfig: config,
      components: {
        current: () => slot.current(),
        swap: (next) => slot.swap(next),
      },
      build: () => {
        builds += 1;
        return { tag: `v${builds}` };
      },
      dispose: () => undefined,
      log: () => undefined,
      error: () => undefined,
    });
    const secret = createMemorySecretStore();
    const keys = createLlmKeyManager({ secret, env: {} });
    const companion = createLlmCompanion({ secret, keys, dataDir: dir });
    const llm = createLlmSettings({ settings, secret, keys, companion, log: () => undefined });
    return {
      dir,
      configPath,
      builds: () => builds,
      llm,
      cleanup: () => {
        keys.clear();
        cleanupTempDir(dir);
      },
    };
  }

  it('llm.save(model 含换行) → EINVALID；config.json 与运行时 profile 字节不变、不 build', async () => {
    const harness = await makeHarness();
    try {
      const configBefore = readFileSync(harness.configPath, 'utf8');
      const patchPath = runtimeProfilePaths(harness.dir).patchPath;
      const patchBefore = readFileSync(patchPath, 'utf8');
      await assert.rejects(
        () => harness.llm.save({
          baseUrl: BASE_LLM.baseUrl,
          model: "deepseek-flash'\nfoo: bar",
          reasoningEffort: 'auto',
          apiKeyEnv: KEY_ENV,
          apiKey: 'sk-should-not-save',
        }),
        (err: unknown) => {
          const failure = err as SettingsError;
          assert.equal(failure.code, 'EINVALID');
          assert.equal(failure.fields[0]?.path, 'llm.model');
          assert.equal(String(err).includes('sk-should-not-save'), false, '错误不得含 key');
          return true;
        },
      );
      assert.equal(readFileSync(harness.configPath, 'utf8'), configBefore, 'config.json 不得改动');
      assert.equal(readFileSync(patchPath, 'utf8'), patchBefore, '运行时 profile 不得改动');
      assert.equal(harness.builds(), 0, '校验失败不得进入 build/事务');
      assert.equal(harness.llm.view().model, 'deepseek-flash', '视图仍是旧值');
    } finally {
      harness.cleanup();
    }
  });

  it('直接调用 ensureRuntimeProfile（渲染路径）也拒绝坏标量，且不写文件', async () => {
    const dir = makeTempDir('llm-validation-render-');
    try {
      await assert.rejects(
        () => ensureRuntimeProfile({ dataDir: dir, llm: { ...BASE_LLM, model: 'a\nb: c' } }),
        (err: unknown) => {
          assert.equal((err as SettingsError).code, 'EINVALID');
          return true;
        },
      );
      assert.equal(existsSync(runtimeProfilePaths(dir).dir), false, '渲染/校验失败不得创建 profile 目录');
    } finally {
      cleanupTempDir(dir);
    }
  });
});
