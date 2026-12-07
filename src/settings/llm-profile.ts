/**
 * 运行时 DSH profile 的生成（spec §4.1，决策 D5：**唯一**的 provider 配置来源；I-5 修复：渲染路径
 * 每次产出都过 `dsh-llm-pi-ai` 的 `Config()` schema 校验）。
 *
 * 为什么必须复制：`loadProfileDirectory()` 要求 profile 目录内有 `package.json`，并且会**往 profile
 * 目录写文件**（`cordis.yml`，以及在存在 retired bundle 时回写 `package.json`）——安装目录可能只读，
 * 所以运行时 profile 一律落在 `<dataDir>/dsh-profile/`，包内 `profiles/synaptex/` 只作复制种子。
 * 依赖解析仍以**包内 `package.json`** 为 installAnchor（`resolveBundleDir` 先查 installAnchor，
 * 已实测：`@deepseek-ai/dsh-base` 从 Synaptex 的 node_modules 解析成功），因此 profile 里不需要 node_modules。
 *
 * 渲染规则（逐字段白名单，**不许**把配置对象直接序列化）：
 * - 因为 pi-ai 的 schema **不拒绝未知键**（实测把 `reasoningEffort` 写成单数会被静默放过、
 *   能力静默丢失），所以拼写只由本文件保证，并由单测 + `Config()` 双重锁死；
 * - `api` 恒为 `openai-completions`（`chat-completions` 是 Synaptex 侧的值，pi-ai 只认前者）；
 * - `reasoningEfforts` 只声明模型目录里**确实支持**的档位；只有 `off` 允许留空（YAML null）；
 * - 一个非 off 档位都没有（非推理模型）→ `reasoningEfforts: false`；
 * - 所有标量用单引号包裹（`'` → `''`），数字/布尔不加引号；
 * - 渲染前先拒绝控制字符/首尾空白（否则 YAML 被换行打断，保存成功但首次 boot 才失败）。
 *
 * 校验分层（唯一事实源 → 文本 → schema）：
 * 1. `buildProfileModel()` 产出与文本逐字段一致的 model（渲染/校验共用同一对象，不会各写一份）；
 * 2. `renderProfilePatch()` 只格式化 model；
 * 3. `ensureRuntimeProfile()` **每次**写盘前用 `Config()` 校验 model 的 provider 段，失败即抛错、不落盘。
 *
 * 注意：这里**不**给 `agent-default-model` 设 `reasoningEffort`（避免 session-title 之类的辅助调用
 * 被拉高思考强度）；思考强度只经 `agentOptions` 给答案 agent。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig, LlmConfig } from '../types.js';
import { nodeFileOps, systemTimers, writeConfigAtomic } from './config-store.js';
import { SettingsError } from './errors.js';
import { EFFORT_WIRE_VALUES, modelCapability } from './llm-catalog.js';
import type { FileOps, TimerApi } from './types.js';

/** 运行时 profile 目录名（`<dataDir>/dsh-profile`）。 */
export const RUNTIME_PROFILE_DIR_NAME = 'dsh-profile';
/** 包内种子 profile 目录名（`profiles/synaptex`）。 */
export const PACKAGED_PROFILE_DIR_NAME = 'synaptex';
/** DSH 侧 provider 路由 id（沿用历史值 `litllm`，避免额外改名风险）。 */
export const DSH_PROVIDER_ID = 'litllm';
/** 模型上下文窗口（沿用静态 profile 的值，spec §4.1）。 */
export const DSH_CONTEXT_WINDOW = 1_000_000;
/** 缺省模型（与 `src/config.ts` 的 `DEFAULT_LLM.model` 一致；只在 config.llm 缺省时兜底）。 */
export const DEFAULT_MODEL = 'deepseek-flash';

const MANIFEST_FILE = 'package.json';
const CORDIS_FILE = 'cordis.yml';
const PATCH_FILE = 'cordis.patch.yml';

/** 控制字符（含换行/制表符/NUL/DEL）：会让 YAML 断行或注入额外键。 */
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

export interface RuntimeProfilePaths {
  /** profile 目录（`<dataDir>/dsh-profile`）。 */
  dir: string;
  /** `dir/package.json`（复制种子；boot 需要）。 */
  manifestPath: string;
  /** `dir/cordis.patch.yml`（每次按设置渲染）。 */
  patchPath: string;
  /** `dir/cordis.yml`（boot 会重写，保留种子以免首次写失败时更晚暴露问题）。 */
  cordisPath: string;
}

export function runtimeProfilePaths(dataDir: string): RuntimeProfilePaths {
  const dir = path.join(path.resolve(dataDir), RUNTIME_PROFILE_DIR_NAME);
  return {
    dir,
    manifestPath: path.join(dir, MANIFEST_FILE),
    patchPath: path.join(dir, PATCH_FILE),
    cordisPath: path.join(dir, CORDIS_FILE),
  };
}

/** 包内种子目录：`dist/src/settings/llm-profile.js` → `../../../profiles/synaptex/`。 */
export function packagedSeedDir(): string {
  return fileURLToPath(new URL(`../../../profiles/${PACKAGED_PROFILE_DIR_NAME}/`, import.meta.url));
}

export interface ProfileRenderInput {
  llm: LlmConfig;
  /** 缺省 `DSH_PROVIDER_ID`。 */
  provider?: string;
  contextWindow?: number;
}

/** 与 patch 文本 `providers.<provider>` 逐字段一致的 provider 配置（渲染与校验的唯一来源）。 */
export interface ProfileProviderConfig {
  apiKeyEnv: string;
  api: 'openai-completions';
  baseURL: string;
  models: Array<{
    id: string;
    contextWindow: number;
    /** 显式档位 → 线上拼写（`off` 为 null）；非推理模型为 `false`。 */
    reasoningEfforts: Record<string, string | null> | false;
  }>;
}

export interface ProfileModel {
  provider: string;
  hmrDisabled: true;
  defaultModel: { provider: string; model: string };
  providerConfig: ProfileProviderConfig;
}

/** YAML 单引号标量（`'` → `''`）。 */
function quoteYaml(value: string): string {
  return `'${value.split("'").join("''")}'`;
}

/** 渲染前拒绝控制字符/首尾空白（Injection guard：换行会打断 YAML 结构）。 */
function assertProfileScalar(value: string, label: string): string {
  if (CONTROL_CHAR.test(value) || value !== value.trim() || value === '') {
    throw new SettingsError(
      `LLM 配置应用失败：${label} 不得包含控制字符或首尾空白（运行时 profile 会被破坏）。配置未改动。`,
      { code: 'EINVALID', fields: [{ path: label, message: `${label} 含控制字符或首尾空白` }] },
    );
  }
  return value;
}

/** 由设置构建 profile 模型（纯函数，不碰磁盘、不做 IO）。 */
export function buildProfileModel(input: ProfileRenderInput): ProfileModel {
  const provider = input.provider ?? DSH_PROVIDER_ID;
  const contextWindow = input.contextWindow ?? DSH_CONTEXT_WINDOW;
  const { llm } = input;
  assertProfileScalar(llm.model, 'llm.model');
  assertProfileScalar(llm.baseUrl, 'llm.baseUrl');
  assertProfileScalar(llm.apiKeyEnv, 'llm.apiKeyEnv');
  const capability = modelCapability(llm.model);
  const reasoning = capability.efforts.filter((effort) => effort !== 'off');
  let reasoningEfforts: Record<string, string | null> | false;
  if (reasoning.length === 0) {
    // 非推理模型：`reasoningEfforts: false`（schema 里 false 与 map 是 union 的两个分支）。
    reasoningEfforts = false;
  } else {
    reasoningEfforts = {};
    for (const effort of capability.efforts) {
      reasoningEfforts[effort] = EFFORT_WIRE_VALUES[effort];
    }
  }
  return {
    provider,
    hmrDisabled: true,
    defaultModel: { provider, model: llm.model },
    providerConfig: {
      apiKeyEnv: llm.apiKeyEnv,
      api: 'openai-completions',
      baseURL: llm.baseUrl,
      models: [{ id: llm.model, contextWindow, reasoningEfforts }],
    },
  };
}

/**
 * 渲染完整 `cordis.patch.yml` 文本（纯函数，不碰磁盘）。
 * 输出逐行固定：首行注释 + hmr 关闭 + 默认模型 + llm-pi-ai provider。
 */
export function renderProfilePatch(input: ProfileRenderInput): string {
  return renderProfilePatchModel(buildProfileModel(input));
}

/** 把 model 格式化成 patch 文本（唯一格式化点）。 */
function renderProfilePatchModel(model: ProfileModel): string {
  const provider = model.provider;
  const providerConfig = model.providerConfig;
  const lines: string[] = [
    '# 由 Synaptex settings 生成，请勿手工编辑（T3）。',
    '- id: hmr',
    "  name: '@deepseek-ai/dsh-hmr'",
    `  disabled: ${model.hmrDisabled ? 'true' : 'false'}`,
    '',
    '- id: agent-default-model',
    "  name: '@deepseek-ai/dsh-agent-default-model'",
    '  config:',
    `    provider: ${quoteYaml(provider)}`,
    `    model: ${quoteYaml(model.defaultModel.model)}`,
    '',
    '- id: llm-pi-ai',
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    '  config:',
    '    providers:',
    `      ${provider}:`,
    `        apiKeyEnv: ${quoteYaml(providerConfig.apiKeyEnv)}`,
    `        api: ${quoteYaml(providerConfig.api)}`,
    `        baseURL: ${quoteYaml(providerConfig.baseURL)}`,
    '        models:',
  ];
  for (const entry of providerConfig.models) {
    lines.push(`          - id: ${quoteYaml(entry.id)}`);
    lines.push(`            contextWindow: ${entry.contextWindow}`);
    if (entry.reasoningEfforts === false) {
      lines.push('            reasoningEfforts: false');
    } else {
      lines.push('            reasoningEfforts:');
      for (const [effort, wire] of Object.entries(entry.reasoningEfforts)) {
        lines.push(wire === null ? `              ${effort}:` : `              ${effort}: ${quoteYaml(wire)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * schema 校验器：接收与文本同源的 model，必须通过 `dsh-llm-pi-ai` 的 `Config()`。
 * 失败抛 `SettingsError`（不落盘、不改配置）。
 */
export type ProfileSchemaValidator = (model: ProfileModel) => void | Promise<void>;

let piAiConfigPromise: Promise<((value: unknown) => unknown) | undefined> | undefined;

/** 懒加载 `@deepseek-ai/dsh-llm-pi-ai` 的 `Config()`（只 import 一次）。 */
async function loadPiAiConfig(): Promise<((value: unknown) => unknown) | undefined> {
  piAiConfigPromise ??= import('@deepseek-ai/dsh-llm-pi-ai')
    .then((mod) => (mod as { Config?: (value: unknown) => unknown }).Config)
    .catch((err: unknown) => {
      // 失败不缓存：安装修复后下一次保存可自愈。
      piAiConfigPromise = undefined;
      throw err;
    });
  return piAiConfigPromise;
}

/**
 * 默认校验器：`Config({ providers: { <provider>: <providerConfig> } })`。
 * 依赖缺失/不导出 `Config` → `EWRITE`（安装不完整，宁可拒绝保存也不写坏 profile）。
 */
export const defaultProfileSchemaValidator: ProfileSchemaValidator = async (model) => {
  let validate: ((value: unknown) => unknown) | undefined;
  try {
    validate = await loadPiAiConfig();
  } catch (err) {
    throw new SettingsError(
      'LLM 配置应用失败：无法加载 @deepseek-ai/dsh-llm-pi-ai 的 schema 校验器（依赖缺失或安装不完整）。'
        + `原因：${err instanceof Error ? err.message : String(err)}。配置未改动。`,
      { code: 'EWRITE', cause: err },
    );
  }
  if (validate === undefined) {
    throw new SettingsError(
      'LLM 配置应用失败：@deepseek-ai/dsh-llm-pi-ai 未导出 Config()，无法校验运行时 profile。配置未改动。',
      { code: 'EWRITE' },
    );
  }
  try {
    validate({ providers: { [model.provider]: model.providerConfig } });
  } catch (err) {
    throw new SettingsError(
      'LLM 配置应用失败：渲染出的 provider 配置未通过 dsh-llm-pi-ai 的 Config() 校验。'
        + `原因：${err instanceof Error ? err.message : String(err)}。配置未改动。`,
      { code: 'EINVALID', cause: err },
    );
  }
};

export interface EnsureProfileOptions extends ProfileRenderInput {
  dataDir: string;
  /** 缺省 `packagedSeedDir()`；测试指向临时种子目录。 */
  seedDir?: string;
  fs?: FileOps;
  timers?: TimerApi;
  /** 缺省 `defaultProfileSchemaValidator`；测试可注入 spy/失败。 */
  validate?: ProfileSchemaValidator;
}

export interface EnsureProfileResult {
  paths: RuntimeProfilePaths;
  /** 本次渲染的 patch 文本（回滚时用它写回）。 */
  patchText: string;
  /**
   * 本次创建的相对文件名（首次启动：`package.json` / `cordis.yml` / `cordis.patch.yml`）。
   */
  created: string[];
  /** patch 文本是否变化（变化即已原子替换）。 */
  changed: boolean;
  /** 与 patch 文本同源的 model（诊断/测试用）。 */
  model: ProfileModel;
}

function writeError(file: string, cause: unknown): SettingsError {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return new SettingsError(
    `LLM 配置应用失败：无法写入运行时 DSH profile 文件（${path.basename(file)}）。`
      + `原因：${code ?? (cause instanceof Error ? cause.message : String(cause))}。配置未改动。`,
    { code: 'EWRITE', cause, details: { file } },
  );
}

/** 从种子复制（内容不同才写）；返回是否发生写入。 */
function syncSeedFile(
  target: string,
  seed: string,
  ops: FileOps,
  timers: TimerApi,
): boolean {
  let seedText: string;
  try {
    seedText = ops.readText(seed);
  } catch (err) {
    throw new SettingsError(
      `LLM 配置应用失败：缺少 DSH profile 种子文件（${seed}）。`
        + '原因：安装不完整（profiles/synaptex 缺失）。请重新安装或检查包内容。',
      { code: 'EWRITE', cause: err, details: { file: seed } },
    );
  }
  let current: string | undefined;
  try {
    current = ops.exists(target) ? ops.readText(target) : undefined;
  } catch (err) {
    throw writeError(target, err);
  }
  if (current === seedText) return false;
  try {
    writeConfigAtomic(target, seedText, { fs: ops, timers });
  } catch (err) {
    if (err instanceof SettingsError) throw err;
    throw writeError(target, err);
  }
  return true;
}

/**
 * 同步、幂等：渲染 → **schema 校验**（缺省 `Config()`）→ 缺文件才从种子复制 → patch 内容变化才原子替换。
 * 任一 IO/校验失败抛 `SettingsError`，且不留半成品（校验在任何写盘之前；写盘走 `writeConfigAtomic`）。
 */
export async function ensureRuntimeProfile(options: EnsureProfileOptions): Promise<EnsureProfileResult> {
  const ops = options.fs ?? nodeFileOps;
  const timers = options.timers ?? systemTimers;
  const seedDir = path.resolve(options.seedDir ?? packagedSeedDir());
  const paths = runtimeProfilePaths(options.dataDir);
  const model = buildProfileModel(options);
  // I-5：每次渲染产出都过 schema 校验；失败不得落任何文件（包括种子复制）。
  await (options.validate ?? defaultProfileSchemaValidator)(model);
  const patchText = renderProfilePatchModel(model);
  const created: string[] = [];

  try {
    ops.mkdirp(paths.dir);
  } catch (err) {
    throw writeError(paths.dir, err);
  }

  const manifestSeed = path.join(seedDir, MANIFEST_FILE);
  const cordisSeed = path.join(seedDir, CORDIS_FILE);
  const manifestExisted = ops.exists(paths.manifestPath);
  const cordisExisted = ops.exists(paths.cordisPath);
  const patchExisted = ops.exists(paths.patchPath);

  syncSeedFile(paths.manifestPath, manifestSeed, ops, timers);
  syncSeedFile(paths.cordisPath, cordisSeed, ops, timers);
  if (!manifestExisted) created.push(MANIFEST_FILE);
  if (!cordisExisted) created.push(CORDIS_FILE);

  let changed = true;
  try {
    const current = patchExisted ? ops.readText(paths.patchPath) : undefined;
    changed = current !== patchText;
    if (changed) writeConfigAtomic(paths.patchPath, patchText, { fs: ops, timers });
  } catch (err) {
    if (err instanceof SettingsError) throw err;
    throw writeError(paths.patchPath, err);
  }
  if (!patchExisted) created.push(PATCH_FILE);

  return { paths, patchText, created, changed, model };
}

/**
 * 读取当前运行时 profile 的 patch 文本（不做渲染、不写盘）。
 * 返回 `undefined` = 文件不存在或不可读（调用方按"无可恢复的旧文本"处理）。
 */
export function readProfilePatchText(
  dataDir: string,
  options: { fs?: FileOps } = {},
): string | undefined {
  const ops = options.fs ?? nodeFileOps;
  const paths = runtimeProfilePaths(dataDir);
  try {
    return ops.exists(paths.patchPath) ? ops.readText(paths.patchPath) : undefined;
  } catch {
    return undefined;
  }
}

/** 把指定 patch 文本写回运行时 profile（热应用回滚用）。 */
export function writeProfilePatchAtomic(
  dataDir: string,
  patchText: string,
  options: { fs?: FileOps; timers?: TimerApi } = {},
): void {
  const paths = runtimeProfilePaths(dataDir);
  try {
    writeConfigAtomic(paths.patchPath, patchText, {
      ...(options.fs === undefined ? {} : { fs: options.fs }),
      ...(options.timers === undefined ? {} : { timers: options.timers }),
    });
  } catch (err) {
    throw writeError(paths.patchPath, err);
  }
}

/** DSH Answerer 需要的 LLM 运行期参数（不含 key）。 */
export interface DshLlmOptions {
  provider: string;
  model: string;
  /** `'auto'` → 字段缺省（省略，交适配器默认）。 */
  reasoningEffort?: string;
  profileDir: string;
  dshHome: string;
}

/**
 * 由配置派生 DSH 运行期参数。`reasoningEffort: 'auto'` 时**不写该键**
 * （spec §4.1-3：`auto` 省略，交适配器默认）。
 */
export function resolveDshLlmOptions(
  config: AppConfig,
  dataDir: string,
  profileDir?: string,
): DshLlmOptions {
  const llm = config.llm;
  const effort = llm?.reasoningEffort ?? 'auto';
  const options: DshLlmOptions = {
    provider: DSH_PROVIDER_ID,
    model: llm?.model ?? DEFAULT_MODEL,
    profileDir: profileDir ?? runtimeProfilePaths(dataDir).dir,
    dshHome: path.join(path.resolve(dataDir), 'dsh-home'),
  };
  if (effort !== 'auto') options.reasoningEffort = effort;
  return options;
}

export interface PrepareDshRuntimeOptions {
  config: AppConfig;
  /** 数据目录（运行时 profile 与 dsh-home 的父目录）。 */
  dataDir: string;
  /** 当前有效 llm（CLI 在 `config.llm` 缺省时用内置默认值兜底）。 */
  llm: LlmConfig;
  seedDir?: string;
  fs?: FileOps;
  timers?: TimerApi;
  validate?: ProfileSchemaValidator;
}

export interface PreparedDshRuntime {
  profile: EnsureProfileResult;
  llm: DshLlmOptions;
}

/**
 * 一次性准备好 DSH 运行期参数：渲染+校验运行时 profile（I-6：CLI `answer`/`mcp`/`dsh-check`
 * 与 `startService` 共用同一事实源，不再回落到包内 profile）。
 */
export async function prepareDshRuntime(options: PrepareDshRuntimeOptions): Promise<PreparedDshRuntime> {
  const profile = await ensureRuntimeProfile({
    dataDir: options.dataDir,
    llm: options.llm,
    ...(options.seedDir === undefined ? {} : { seedDir: options.seedDir }),
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    ...(options.validate === undefined ? {} : { validate: options.validate }),
  });
  return {
    profile,
    llm: resolveDshLlmOptions(options.config, options.dataDir, profile.paths.dir),
  };
}
