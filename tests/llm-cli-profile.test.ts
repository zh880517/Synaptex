/**
 * T3 Important 回归（I-6）：CLI `answer`/`mcp` 与 `checkDsh` 必须使用**运行时渲染**的 profile。
 *
 * 静态 profile `profiles/synaptex/cordis.patch.yml` 已删除；包内只剩 `package.json` + `cordis.yml`
 * 作复制种子。修复前 CLI/`checkDsh` 仍走包内 profile（`llm-pi-ai` 零路由、HMR 重新开启）。
 *
 * 覆盖方式（按 Lead 裁决"不真 boot"）：
 * 1. `prepareDshRuntime`：真实行为（temp dataDir 下渲染 profile，返回 profileDir/dshHome）；
 * 2. `checkDsh({profileDir,dshHome,boot})`：注入假 boot，断言路径如实透传（不启动 DSH）；
 * 3. `buildAnswerService(..., llmRuntime)`：构造出的 DshAnswerer 保存运行时 profileDir；
 * 4. 静态接线锁：`src/cli.ts` 的 answer/mcp/dsh-check 都经 `prepareCliDshRuntime`，且不再有无 profile 调用。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { checkDsh, type DshBootOptions, type DshRuntime } from '../src/dsh/boot.js';
import { prepareDshRuntime, runtimeProfilePaths } from '../src/settings/llm-profile.js';
import { buildAnswerService } from '../src/service/assemble.js';
import type { AppConfig, GatewayRunner, KbSection, LlmConfig, SectionStore } from '../src/types.js';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

const KEY_ENV = 'SYNAPTEX_T3FIX_CLI_KEY';
const LLM: LlmConfig = {
  baseUrl: 'https://llm.example.com/v1',
  model: 'deepseek-flash',
  apiKeyEnv: KEY_ENV,
  api: 'chat-completions',
  reasoningEffort: 'auto',
};

function makeConfig(llm: Partial<LlmConfig> = {}): AppConfig {
  return { ...defaultConfig(), llm: { ...LLM, ...llm } };
}

const SECTIONS: SectionStore = {
  getSections: (uri: string): KbSection[] => [{ uri, heading: 'H', level: 2, text: '正文' }],
};

const GATEWAY: GatewayRunner = {
  async search() {
    throw new Error('unused');
  },
};

describe('I-6：CLI / dsh-check 使用运行时 profile', () => {
  it('prepareDshRuntime 在 <dataDir>/dsh-profile 渲染并返回运行时参数（含 dshHome）', async () => {
    const dir = makeTempDir('llm-cli-profile-');
    try {
      const config = makeConfig({ model: 'deepseek-pro', reasoningEffort: 'high' });
      const prepared = await prepareDshRuntime({ config, dataDir: dir, llm: config.llm ?? LLM });
      const expectedDir = path.join(dir, 'dsh-profile');
      assert.equal(prepared.profile.paths.dir, expectedDir);
      assert.equal(prepared.llm.profileDir, expectedDir, 'DSH 运行期参数必须指向渲染目录');
      assert.equal(prepared.llm.dshHome, path.join(dir, 'dsh-home'));
      assert.equal(prepared.llm.provider, 'litllm');
      assert.equal(prepared.llm.model, 'deepseek-pro');
      assert.equal(prepared.llm.reasoningEffort, 'high');
      assert.equal(existsSync(path.join(expectedDir, 'cordis.patch.yml')), true);
      const patch = readFileSync(path.join(expectedDir, 'cordis.patch.yml'), 'utf8');
      assert.ok(patch.includes("id: 'deepseek-pro'"), patch);
      assert.ok(patch.includes("baseURL: 'https://llm.example.com/v1'"), patch);
      // 幂等：第二次 changed=false。
      const again = await prepareDshRuntime({ config, dataDir: dir, llm: config.llm ?? LLM });
      assert.equal(again.profile.changed, false);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('checkDsh 把 profileDir/dshHome 透传给 boot，并在结果里如实反映', async () => {
    const dir = makeTempDir('llm-cli-dshcheck-');
    try {
      const seen: DshBootOptions[] = [];
      const stubRuntime: DshRuntime = {
        ctx: { get: () => ({ mocked: true }) },
        async dispose() {
          return undefined;
        },
      };
      const result = await checkDsh({
        profileDir: path.join(dir, 'dsh-profile'),
        dshHome: path.join(dir, 'dsh-home'),
        boot: async (options: DshBootOptions = {}) => {
          seen.push(options);
          return stubRuntime;
        },
      });
      assert.equal(seen.length, 1, 'checkDsh 必须调用一次 boot');
      assert.equal(seen[0]?.profileDir, path.join(dir, 'dsh-profile'), '必须用运行时 profile 而不是包内 profile');
      assert.equal(seen[0]?.dshHome, path.join(dir, 'dsh-home'));
      assert.deepEqual(result.services, { agents: true, llm: true, tools: true, systemPrompt: true });
      assert.equal(result.profileDir, path.join(dir, 'dsh-profile'), '结果必须如实带出使用的 profile');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('buildAnswerService 传入的运行时参数落到 fast/deep DshAnswerer（profileDir 供 bootDsh 用）', () => {
    const dir = makeTempDir('llm-cli-answer-');
    const previous = process.env[KEY_ENV];
    process.env[KEY_ENV] = 'sk-cli-profile-test';
    try {
      const config = makeConfig();
      const llmRuntime = {
        provider: 'litllm',
        model: 'deepseek-flash',
        profileDir: runtimeProfilePaths(dir).dir,
      };
      const answer = buildAnswerService(config, SECTIONS, GATEWAY, () => undefined, path.join(dir, 'dsh-home'), llmRuntime);
      assert.ok(answer);
      const runtime = answer as unknown as {
        fastAnswerer: { profileDir?: string; dshHome?: string };
        deepAnswerer: { profileDir?: string; dshHome?: string };
      };
      assert.equal(runtime.fastAnswerer.profileDir, runtimeProfilePaths(dir).dir);
      assert.equal(runtime.deepAnswerer.profileDir, runtimeProfilePaths(dir).dir);
      assert.equal(runtime.fastAnswerer.dshHome, path.join(dir, 'dsh-home'));
    } finally {
      if (previous === undefined) delete process.env[KEY_ENV];
      else process.env[KEY_ENV] = previous;
      cleanupTempDir(dir);
    }
  });

  it('静态接线锁：cli.ts 的 answer/mcp/dsh-check 都经 prepareCliDshRuntime，且无包内 profile 调用', () => {
    const cli = readFileSync(path.join(WORKSPACE_ROOT, 'src', 'cli.ts'), 'utf8');
    assert.match(cli, /createDpapiSecretStore/);
    assert.match(cli, /createLlmKeyManager/);
    assert.equal([...cli.matchAll(/prepareCliLlmKey\(config\)/g)].length, 3, 'answer/mcp/dsh-check 都必须同步 DPAPI 密钥');
    assert.match(cli, /keyManager\?\.clear\(\)/, 'CLI 必须在退出路径清理进程内密钥注入');
    const calls = [...cli.matchAll(/prepareCliDshRuntime\(config\)/g)];
    assert.equal(calls.length, 3, 'answer/mcp/dsh-check 三处都必须准备运行时 profile');
    // 禁止再出现"没有运行时 profile 的 buildAnswerService 调用"。
    assert.doesNotMatch(cli, /buildAnswerService\(config, store, gateway\)/);
    assert.doesNotMatch(cli, /buildAnswerService\(config, store, bareGateway\)/);
    // 两处 answer 构造都必须把 prepared runtime 的两个参数传下去。
    const wiring = [...cli.matchAll(/buildAnswerService\(config, store, \w+, undefined, prepared\.llm\.dshHome, prepared\.llm/g)];
    assert.equal(wiring.length, 2, 'answer/mcp 构造必须显式传运行时 profile');
    assert.match(cli, /checkDsh\(\{\s*profileDir: prepared\.profile\.paths\.dir,\s*dshHome: prepared\.llm\.dshHome,\s*\}\)/);
    assert.match(cli, /运行时渲染/, 'dsh-check 输出必须如实反映使用渲染 profile');
    // 包内 profile 只剩复制种子（不得再有静态 patch）。
    assert.equal(existsSync(path.join(WORKSPACE_ROOT, 'profiles', 'synaptex', 'cordis.patch.yml')), false);
    assert.equal(existsSync(path.join(WORKSPACE_ROOT, 'profiles', 'synaptex', 'package.json')), true);
    assert.equal(existsSync(path.join(WORKSPACE_ROOT, 'profiles', 'synaptex', 'cordis.yml')), true);
  });
});
