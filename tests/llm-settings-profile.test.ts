/**
 * T3 运行时 DSH profile 生成（`src/settings/llm-profile.ts`）。
 *
 * 三层锁（见交付报告）：
 * 1. **文本层**：渲染结果逐行 deepEqual（防止有人"顺手"改缩进/引号/拼写）；
 * 2. **解析层**：用 `@deepseek-ai/dsh-app-boot` 的 `loadProfileDirectory` 真解析生成的 yml，
 *    断言 `id==='llm-pi-ai'` 的 config 与输入逐字段一致（含单引号转义往返）；
 * 3. **schema 层**：把解析出的 provider 交给 `@deepseek-ai/dsh-llm-pi-ai` 的 `Config()`，
 *    必须通过；负例（`api: chat-completions`）必须被拒且消息列出合法枚举。
 *
 * 依赖缺失时（包未安装对应 DSH 版本）用 `t.skip` 明确跳过，不静默；本机实测可跑（报告有真实输出）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { SettingsError } from '../src/settings/index.js';
import {
  DSH_CONTEXT_WINDOW,
  DSH_PROVIDER_ID,
  RUNTIME_PROFILE_DIR_NAME,
  defaultProfileSchemaValidator,
  ensureRuntimeProfile,
  packagedSeedDir,
  readProfilePatchText,
  renderProfilePatch,
  resolveDshLlmOptions,
  runtimeProfilePaths,
  writeProfilePatchAtomic,
} from '../src/settings/llm-profile.js';
import type { AppConfig, LlmConfig } from '../src/types.js';
import { defaultConfig } from '../src/config.js';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const LLM: LlmConfig = {
  baseUrl: 'https://llm.moontontech.net/v1',
  model: 'deepseek-flash',
  apiKeyEnv: 'LITLLM_API_KEY',
  api: 'chat-completions',
  reasoningEffort: 'auto',
};

/** §3.4 的期望文本（逐行）。 */
const EXPECTED_LINES = [
  '# 由 Synaptex settings 生成，请勿手工编辑（T3）。',
  '- id: hmr',
  "  name: '@deepseek-ai/dsh-hmr'",
  '  disabled: true',
  '',
  '- id: agent-default-model',
  "  name: '@deepseek-ai/dsh-agent-default-model'",
  '  config:',
  "    provider: 'litllm'",
  "    model: 'deepseek-flash'",
  '',
  '- id: llm-pi-ai',
  "  name: '@deepseek-ai/dsh-llm-pi-ai'",
  '  config:',
  '    providers:',
  '      litllm:',
  "        apiKeyEnv: 'LITLLM_API_KEY'",
  "        api: 'openai-completions'",
  "        baseURL: 'https://llm.moontontech.net/v1'",
  '        models:',
  "          - id: 'deepseek-flash'",
  '            contextWindow: 1000000',
  '            reasoningEfforts:',
  '              off:',
  "              low: 'low'",
  "              medium: 'medium'",
  "              high: 'high'",
  '',
];

interface PatchRow {
  id?: string;
  disabled?: boolean;
  config?: { providers?: Record<string, unknown> };
}

/** 解析层：真解析生成的 profile（返回 undefined = 依赖缺失，调用方 skip）。 */
async function parseGeneratedProfile(dir: string): Promise<PatchRow[] | undefined> {
  let appBoot: { loadProfileDirectory?: (...args: never[]) => unknown };
  try {
    appBoot = (await import('@deepseek-ai/dsh-app-boot')) as typeof appBoot;
  } catch {
    return undefined;
  }
  const load = appBoot.loadProfileDirectory as unknown as
    | ((binName: string, dir: string, anchor: string) => { patches?: PatchRow[] })
    | undefined;
  if (typeof load !== 'function') return undefined;
  const profile = load('dsh', dir, path.join(WORKSPACE_ROOT, 'package.json'));
  return profile.patches ?? [];
}

/** schema 层：pi-ai 的 Config() 校验（返回 undefined = 依赖缺失，调用方 skip）。 */
async function piAiConfig(): Promise<((value: unknown) => unknown) | undefined> {
  try {
    const mod = (await import('@deepseek-ai/dsh-llm-pi-ai')) as { Config?: unknown };
    return mod.Config as ((value: unknown) => unknown) | undefined;
  } catch {
    return undefined;
  }
}

describe('llm-profile：渲染', () => {
  it('renderProfilePatch 逐行等于方案文本', () => {
    const text = renderProfilePatch({ llm: LLM });
    assert.deepEqual(text.split('\n'), EXPECTED_LINES);
    assert.equal(text.endsWith('\n'), true);
  });

  it('特殊字符：单引号转义且不给数字加引号', () => {
    const text = renderProfilePatch({
      llm: { ...LLM, baseUrl: "https://gw.example.com/v1?a='b'", model: 'deep seek' },
      contextWindow: 4096,
    });
    assert.ok(text.includes("baseURL: 'https://gw.example.com/v1?a=''b'''"), text);
    assert.ok(text.includes("          - id: 'deep seek'"), text);
    assert.ok(text.includes('            contextWindow: 4096'), '数字不加引号');
  });

  it('未知模型（目录未命中）→ fallback 四档（标题与断言一致）', () => {
    // 目录里没有"只有 off"的模型，`reasoningEfforts: false` 分支当前不可达：
    // 这里只锁 fallback 行为，不假装覆盖非推理模型分支（M-3）。
    const text = renderProfilePatch({ llm: { ...LLM, model: 'unknown-model' } });
    assert.ok(text.includes('            reasoningEfforts:'), text);
    assert.ok(text.includes("              high: 'high'"), text);
  });
});

describe('llm-profile：渲染路径的 schema 校验（I-5）', () => {
  it('每次渲染产出都过注入的校验器（model 与文本同源）', async () => {
    const dir = makeTempDir('profile-validate-spy-');
    const calls: unknown[] = [];
    try {
      const result = await ensureRuntimeProfile({
        dataDir: dir,
        llm: LLM,
        validate: (model) => {
          calls.push(model);
        },
      });
      assert.equal(calls.length, 1, '每次 ensureRuntimeProfile 必须校验一次');
      const model = calls[0] as {
        provider: string;
        providerConfig: { api: string; baseURL: string; apiKeyEnv: string; models: Array<{ id: string }> };
      };
      assert.equal(model.provider, DSH_PROVIDER_ID);
      assert.equal(model.providerConfig.api, 'openai-completions');
      assert.equal(model.providerConfig.baseURL, LLM.baseUrl);
      assert.equal(model.providerConfig.apiKeyEnv, LLM.apiKeyEnv);
      assert.equal(model.providerConfig.models[0]?.id, LLM.model);
      // 再跑一次（内容不变）也必须再次校验：校验是"每次渲染产出"的一部分，不是首次特例。
      await ensureRuntimeProfile({
        dataDir: dir,
        llm: LLM,
        validate: () => {
          calls.push('second');
        },
      });
      assert.equal(calls.length, 2);
      assert.equal(result.changed, true);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('校验拒绝 → SettingsError，且不写任何 profile 文件（含种子复制）', async () => {
    const dir = makeTempDir('profile-validate-reject-');
    try {
      await assert.rejects(
        () => ensureRuntimeProfile({
          dataDir: dir,
          llm: LLM,
          validate: () => {
            throw new SettingsError('schema 拒绝', { code: 'EINVALID' });
          },
        }),
        (err: unknown) => {
          assert.ok(err instanceof SettingsError);
          assert.equal(err.code, 'EINVALID');
          return true;
        },
      );
      assert.equal(existsSync(runtimeProfilePaths(dir).dir), false, '校验失败不得创建 profile 目录');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('默认校验器 = dsh-llm-pi-ai 的 Config()：接受合法设置、拒绝坏 provider', async () => {
    const dir = makeTempDir('profile-validate-default-');
    try {
      // 默认校验器（真实 Config()）接受本仓库生成的 profile。
      await ensureRuntimeProfile({ dataDir: dir, llm: LLM });
      assert.equal(existsSync(runtimeProfilePaths(dir).patchPath), true);
      // 负例：直接喂坏 provider 给默认校验器 → EINVALID（消息含 schema 原因，且不落盘）。
      const badDir = makeTempDir('profile-validate-default-bad-');
      try {
        await assert.rejects(
          () => ensureRuntimeProfile({
            dataDir: badDir,
            llm: { ...LLM, baseUrl: 'https://gw.example.com/v1' },
            validate: (model) => defaultProfileSchemaValidator({
              ...model,
              providerConfig: { ...model.providerConfig, api: 'chat-completions' as never },
            }),
          }),
          (err: unknown) => {
            assert.ok(err instanceof SettingsError);
            assert.equal(err.code, 'EINVALID');
            assert.match(err.message, /Config\(\)|openai-completions/);
            return true;
          },
        );
        assert.equal(existsSync(runtimeProfilePaths(badDir).patchPath), false);
      } finally {
        cleanupTempDir(badDir);
      }
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('llm-profile：目录生成', () => {
  it('首次生成 package.json / cordis.yml / cordis.patch.yml，内容与渲染一致', async () => {
    const dir = makeTempDir('profile-first-');
    try {
      const result = await ensureRuntimeProfile({ dataDir: dir, llm: LLM });
      assert.deepEqual(result.created, ['package.json', 'cordis.yml', 'cordis.patch.yml']);
      assert.equal(result.changed, true);
      assert.equal(result.paths.dir, path.join(dir, RUNTIME_PROFILE_DIR_NAME));
      assert.equal(readFileSync(result.paths.patchPath, 'utf8'), renderProfilePatch({ llm: LLM }));
      assert.equal(readFileSync(result.paths.manifestPath, 'utf8'), readFileSync(path.join(packagedSeedDir(), 'package.json'), 'utf8'));
      assert.deepEqual(readdirSync(result.paths.dir).sort(), ['cordis.patch.yml', 'cordis.yml', 'package.json']);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('幂等：第二次 created=[] 且 changed=false，文件内容不变', async () => {
    const dir = makeTempDir('profile-idempotent-');
    try {
      const first = await ensureRuntimeProfile({ dataDir: dir, llm: LLM });
      const before = readFileSync(first.paths.patchPath, 'utf8');
      const second = await ensureRuntimeProfile({ dataDir: dir, llm: LLM });
      assert.deepEqual(second.created, []);
      assert.equal(second.changed, false);
      assert.equal(readFileSync(first.paths.patchPath, 'utf8'), before);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('热覆盖：模型变化 → changed=true，旧文本不残留、无 tmp 残留', async () => {
    const dir = makeTempDir('profile-overwrite-');
    try {
      const first = await ensureRuntimeProfile({ dataDir: dir, llm: LLM });
      const second = await ensureRuntimeProfile({ dataDir: dir, llm: { ...LLM, model: 'deepseek-pro' } });
      assert.equal(second.changed, true);
      assert.deepEqual(second.created, []);
      const text = readFileSync(first.paths.patchPath, 'utf8');
      assert.ok(text.includes("          - id: 'deepseek-pro'"), text);
      assert.equal(text.includes("id: 'deepseek-flash'"), false, '旧模型不得残留');
      assert.deepEqual(
        readdirSync(first.paths.dir).filter((name) => name.startsWith('.tmp-config-')),
        [],
      );
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('种子缺失 → SettingsError{EWRITE}，不写 patch', async () => {
    const dir = makeTempDir('profile-noseed-');
    const emptySeed = makeTempDir('profile-emptyseed-');
    try {
      await assert.rejects(
        () => ensureRuntimeProfile({ dataDir: dir, llm: LLM, seedDir: emptySeed }),
        (err: unknown) => {
          assert.ok(err instanceof SettingsError, '应为 SettingsError');
          assert.equal(err.code, 'EWRITE');
          assert.match(err.message, /种子文件/);
          return true;
        },
      );
      assert.equal(existsSync(runtimeProfilePaths(dir).patchPath), false, '失败不得写出 patch');
    } finally {
      cleanupTempDir(emptySeed);
      cleanupTempDir(dir);
    }
  });

  it('writeProfilePatchAtomic 覆盖写回旧文本（热应用回滚用）', async () => {
    const dir = makeTempDir('profile-rollback-');
    try {
      const first = await ensureRuntimeProfile({ dataDir: dir, llm: LLM });
      const original = readFileSync(first.paths.patchPath, 'utf8');
      await ensureRuntimeProfile({ dataDir: dir, llm: { ...LLM, model: 'deepseek-pro' } });
      writeProfilePatchAtomic(dir, original);
      assert.equal(readFileSync(first.paths.patchPath, 'utf8'), original);
      assert.equal(readProfilePatchText(dir), original);
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('llm-profile：解析层与 schema 层', () => {
  it('解析层：llm-pi-ai 的 provider 字段与设置逐字段一致', async (t) => {
    const dir = makeTempDir('profile-parse-');
    try {
      const llm: LlmConfig = { ...LLM, baseUrl: "https://gw.example.com/v1?a='b'", model: 'deep seek' };
      const generated = await ensureRuntimeProfile({ dataDir: dir, llm });
      const rows = await parseGeneratedProfile(generated.paths.dir);
      if (rows === undefined) {
        t.skip('@deepseek-ai/dsh-app-boot 不可用，跳过解析层断言');
        return;
      }
      const row = rows.find((entry) => entry.id === 'llm-pi-ai');
      assert.ok(row, '解析结果里必须有 llm-pi-ai 行');
      const provider = row.config?.providers?.[DSH_PROVIDER_ID] as {
        api: string;
        baseURL: string;
        apiKeyEnv: string;
        models: Array<{ id: string; contextWindow: number; reasoningEfforts: Record<string, unknown> }>;
      };
      assert.ok(provider, '必须有 providers.litllm');
      assert.equal(provider.api, 'openai-completions');
      assert.equal(provider.baseURL, llm.baseUrl, '单引号转义必须能往返');
      assert.equal(provider.apiKeyEnv, llm.apiKeyEnv);
      assert.equal(provider.models[0]?.id, llm.model);
      assert.equal(provider.models[0]?.contextWindow, DSH_CONTEXT_WINDOW);
      assert.deepEqual(provider.models[0]?.reasoningEfforts, {
        off: null,
        low: 'low',
        medium: 'medium',
        high: 'high',
      });
      const defaultModel = rows.find((entry) => entry.id === 'agent-default-model');
      assert.deepEqual(defaultModel?.config, { provider: DSH_PROVIDER_ID, model: llm.model });
      const hmr = rows.find((entry) => entry.id === 'hmr');
      assert.equal(hmr?.disabled, true);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('schema 层：dsh-llm-pi-ai 的 Config() 接受生成的 provider（门禁）', async (t) => {
    const dir = makeTempDir('profile-schema-');
    try {
      const generated = await ensureRuntimeProfile({ dataDir: dir, llm: LLM });
      const rows = await parseGeneratedProfile(generated.paths.dir);
      const validate = await piAiConfig();
      if (rows === undefined || validate === undefined) {
        t.skip('dsh-app-boot 或 dsh-llm-pi-ai 不可用，跳过 schema 层断言');
        return;
      }
      const provider = rows.find((entry) => entry.id === 'llm-pi-ai')?.config?.providers?.[DSH_PROVIDER_ID];
      assert.ok(provider, '必须有 providers.litllm');
      // 不抛即通过 —— 这就是门禁（生命线）。
      // 实测：`providers` 是 schemastery `.volatile()` 字段，Config() 返回值里它不是普通 plain map
      // （`Object.keys()` 只看到内部 `get` 包装），因此不断言返回值内容，只断言"接受"。
      assert.doesNotThrow(() => {
        validate({ providers: { [DSH_PROVIDER_ID]: provider } });
      });
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('schema 层负例：api=chat-completions 被拒，消息列出合法枚举', async (t) => {
    const validate = await piAiConfig();
    if (validate === undefined) {
      t.skip('dsh-llm-pi-ai 不可用，跳过负例');
      return;
    }
    assert.throws(
      () => validate({
        providers: {
          [DSH_PROVIDER_ID]: {
            apiKeyEnv: 'LITLLM_API_KEY',
            api: 'chat-completions',
            baseURL: 'https://llm.moontontech.com/v1',
            models: [{ id: 'deepseek-flash', contextWindow: DSH_CONTEXT_WINDOW }],
          },
        },
      }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        assert.match(message, /openai-completions/, `负例错误消息应列出合法枚举: ${message}`);
        return true;
      },
    );
  });
});

describe('llm-profile：DSH 运行期参数', () => {
  it('auto 时省略 reasoningEffort；显式档位原样带出；路径正确', () => {
    const dir = makeTempDir('profile-dshopts-');
    try {
      const autoConfig: AppConfig = { ...defaultConfig(), llm: { ...LLM } };
      const auto = resolveDshLlmOptions(autoConfig, dir);
      assert.equal('reasoningEffort' in auto, false, 'auto 必须省略该键');
      assert.equal(auto.provider, DSH_PROVIDER_ID);
      assert.equal(auto.model, LLM.model);
      assert.equal(auto.profileDir, path.join(dir, RUNTIME_PROFILE_DIR_NAME));
      assert.equal(auto.dshHome, path.join(dir, 'dsh-home'));

      const high = resolveDshLlmOptions({ ...autoConfig, llm: { ...LLM, reasoningEffort: 'high' } }, dir);
      assert.equal(high.reasoningEffort, 'high');

      const off = resolveDshLlmOptions({ ...autoConfig, llm: { ...LLM, reasoningEffort: 'off' } }, dir);
      assert.equal(off.reasoningEffort, 'off', 'off 是显式档位（不是省略）');
    } finally {
      cleanupTempDir(dir);
    }
  });
});
