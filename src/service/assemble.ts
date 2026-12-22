/**
 * 运行期组件装配（从 `src/cli.ts` 机械搬迁，行为逐字保留）：
 * config → Gateway scope / 裸 Gateway / 按 source 的 client / AnswerService。
 *
 * 这些 helper 是 T1 之后唯一的装配实现：CLI 命令与 `startService` 都从这里取，
 * 不再各自复制一份。
 *
 * T3 起 `assembleComponents()` 是热应用句柄 `H` 的**唯一**构造点：T2 的 `createSettingsService`
 * 通过 `build: (cfg) => assembleComponents(cfg, deps)` 复用它，因此"启动"与"热应用"走同一条构造路径
 * （禁止出现第二套 provider/answer 装配）。
 */
import { resolveDefaultProject, resolveSources } from '../config.js';
import { sourceOrigin } from '../kb/pointer.js';
import { AnswerService } from '../answer/service.js';
import { WorkspaceAnswerService } from '../answer/workspace.js';
import { CitationVerifier } from '../answer/citation-verifier.js';
import { DshAnswerer } from '../answer/dsh-answerer.js';
import type { FederationTool } from '../federation.js';
import { Gateway } from '../gateway.js';
import { createOpenVikingClient } from '../kb/openviking.js';
import { resolveDshLlmOptions } from '../settings/llm-profile.js';
import type { ServiceComponents } from '../settings/types.js';
import { createMemoryTools } from '../sources/index.js';
import type {
  AnswerRunner,
  AppConfig,
  GatewayRunner,
  KbSource,
  SectionStore,
} from '../types.js';
import type { WorkspaceAnswerRunner } from '../types.js';
import type { WorkspaceRuntime } from '../workspace/runtime.js';

export interface GatewayScope {
  sources: KbSource[];
  defaultProject?: string;
}

/** 装配输入：配置 + 已解析 dataDir + 已打开的索引 + 派生 scope。 */
export interface AssembleInput {
  config: AppConfig;
  dataDir: string;
  sections: SectionStore | undefined;
  scope: GatewayScope;
}

/** AnswerService 形状 + 可选 dispose（DSH runtime 释放）。 */
export type DisposableAnswer = AnswerRunner & { dispose?(): Promise<void> | void };

/** DSH 调用配置（provider/model/思考强度/运行时 profile 目录）；不含 key。 */
export interface DshLlmRuntime {
  provider: string;
  /** `config.llm.model`。 */
  model: string;
  /** `undefined` = 省略 `agentOptions.reasoningEffort`（`auto`）。 */
  reasoningEffort?: string;
  profileDir: string;
}

/**
 * 由配置派生运行期 sources + defaultProject。
 * 必须用 `sources` 构造 Gateway：legacy `client` 分支忽略 context.project/scopes，
 * 继续用会让 project/scopes 过滤静默失效。只有 global source 时 defaultProject 为空并打 warning。
 */
export function resolveGatewayScope(
  config: AppConfig,
  warn: (line: string) => void = (line) => console.error(line),
): GatewayScope {
  const configured = resolveSources(config);
  const resolved = resolveDefaultProject(config, configured);
  if (resolved.warning) warn(`[config] ${resolved.warning}`);
  return {
    sources: configured.map((source) => ({
      id: source.id,
      origin: sourceOrigin(source),
      project: source.project,
      scope: source.scope,
      client: createOpenVikingClient(source),
      // 显式传 enabled：Gateway 缺省把漏传视为启用，disabled source 会被误调用。
      enabled: source.enabled,
    })),
    defaultProject: resolved.project,
  };
}

export function buildGateway(config: AppConfig, scope: GatewayScope, sections?: SectionStore): Gateway {
  return new Gateway({
    sources: scope.sources,
    defaultProject: scope.defaultProject,
    config: config.gateway,
    sections,
  });
}

/**
 * 构造 AnswerService（fast/deep + 可选 citation verifier）。
 * - 无索引时只向工作区提供 DSH，普通 /api/answer 保持 503。
 * - 对应 `apiKeyEnv` 环境变量为空 → undefined（不触发 DSH boot）；
 * - `logLine` 收到整行（含 `[answer] ` 前缀），缺省写 stderr → 行为与 CLI 原实现一致。
 * - `llmRuntime`（T3）：provider/model/思考强度/运行时 profile 目录；key 仍经 `apiKeyEnv` 从 env 读取。
 */
export function buildAnswerService(
  config: AppConfig,
  sections: SectionStore | undefined,
  gateway: GatewayRunner,
  logLine?: (line: string) => void,
  /**
   * 内嵌 DSH 的 home（`dataDir/dsh-home`）。显式传入避免 DSH 在未设 SYNAPTEX_HOME 时
   * 回落到真实数据目录（`%APPDATA%\Synaptex` / `~/.synaptex`）写用户目录。
   * 缺省交给 `bootDsh` 的既有默认值（内部 CLI 路径）。
   */
  dshHome?: string,
  /** T3：DSH 调用配置（不含 dshHome；profile 由 settings 渲染）。缺省 = 旧行为（包内 profile）。 */
  llmRuntime?: DshLlmRuntime,
  /** T6/T7：workspace 运行期装配（由 startService 构造一次并跨热应用复用）。 */
  workspace?: WorkspaceRuntime,
): AnswerService | undefined {
  if ((!sections && !workspace) || !config.llm) return undefined;
  const llm = config.llm;
  // I-2：key 必须**惰性**读取（同一实例在 clearKey / apiKeyEnv 变化后立即生效，无需重建）。
  // 构建期仍按同一条件判定 answer 是否可用（无 key → answer 关闭，/api/answer 503）。
  const readApiKey = (): string | undefined => {
    const value = process.env[llm.apiKeyEnv]?.trim();
    return value === undefined || value === '' ? undefined : value;
  };
  if (readApiKey() === undefined) return undefined;
  const answerConfig = config.answer ?? {
    mode: 'auto' as const,
    candidateTopK: 15,
    timeoutMs: 30_000,
    verifyCitations: false,
    citationCheck: 'heuristic' as const,
    citationMinSupport: 0.45,
    citationKeepSupport: 0.8,
    answerability: 'heuristic' as const,
    answerabilityMinLexical: 0.045,
    answerabilityMinScore: 0.355,
    sectionTextLimit: 2_400,
    promptCharLimit: 40_000,
    maxAnswerChars: 900,
    multiHopPrompt: true,
    budget: { maxToolCalls: 6, maxSearchCalls: 4, maxExpandCalls: 2 },
  };
  const emit = logLine ?? ((line: string) => console.error(line));
  const log = (message: string) => emit(`[answer] ${message}`);
  const common = {
    model: llmRuntime?.model ?? config.llm.model,
    gateway,
    sections,
    ...(dshHome === undefined ? {} : { dshHome }),
    ...(llmRuntime === undefined
      ? {}
      : {
        provider: llmRuntime.provider,
        profileDir: llmRuntime.profileDir,
        ...(llmRuntime.reasoningEffort === undefined ? {} : { reasoningEffort: llmRuntime.reasoningEffort }),
      }),
    budget: answerConfig.budget,
    timeoutMs: answerConfig.timeoutMs,
    sectionTextLimit: answerConfig.sectionTextLimit,
    promptCharLimit: answerConfig.promptCharLimit,
    maxAnswerChars: answerConfig.maxAnswerChars,
    multiHopPrompt: answerConfig.multiHopPrompt,
    log,
  };
  const fastAnswerer = new DshAnswerer({ ...common, useTools: false });
  const deepAnswerer = new DshAnswerer({ ...common, useTools: true });
  // strict 需要 verifier；verifyCitations=true 保持向后兼容（config 已映射为 strict）。
  const verifier = (answerConfig.citationCheck === 'strict' || answerConfig.verifyCitations) && config.llm
    ? new CitationVerifier({
      baseUrl: config.llm.baseUrl,
      model: common.model,
      // 惰性取 key：clearKey 后立刻不再带旧 key（也不发请求）。
      apiKeyProvider: readApiKey,
      timeoutMs: Math.min(30_000, answerConfig.timeoutMs),
      ...(llmRuntime?.reasoningEffort === undefined ? {} : { reasoningEffort: llmRuntime.reasoningEffort }),
    })
    : undefined;
  const workspaceAnswer: WorkspaceAnswerRunner | undefined = workspace === undefined
    ? undefined
    : new WorkspaceAnswerService({
      gateway,
      sections,
      workspaces: workspace.store,
      sources: () => resolveSources(config),
      codeGraph: workspace.detector,
      codeGraphBackend: workspace.codeGraph,
      grepBackend: workspace.grep,
      dsh: deepAnswerer,
      maxAnswerChars: answerConfig.maxAnswerChars,
      topKDefault: answerConfig.candidateTopK,
      log: (message: string) => log(`[workspace] ${message}`),
    });
  return new AnswerService({
    gateway,
    sections: sections ?? { getSections: () => null },
    fastAnswerer,
    deepAnswerer,
    verifier,
    mode: answerConfig.mode,
    candidateTopK: answerConfig.candidateTopK,
    citationCheck: answerConfig.citationCheck,
    citationMinSupport: answerConfig.citationMinSupport,
    citationKeepSupport: answerConfig.citationKeepSupport,
    answerability: answerConfig.answerability,
    answerabilityMinLexical: answerConfig.answerabilityMinLexical,
    answerabilityMinScore: answerConfig.answerabilityMinScore,
    ...(workspaceAnswer === undefined ? {} : { workspaceAnswer }),
    log,
  });
}

/** 热应用句柄（T2 `ServiceComponents<A>` 的具体化；启动与热应用共用同一形状）。 */
export interface ServiceHandles extends ServiceComponents<DisposableAnswer> {
  config: AppConfig;
  gateway: GatewayRunner;
  answer?: DisposableAnswer & {
    /** 等到在途答案结束（`AnswerService` 提供；测试替身可省略）。 */
    waitIdle?(timeoutMs?: number): Promise<{ drained: boolean; inFlight: number }>;
  };
  memoryTools: readonly FederationTool[];
  defaultProject?: string;
  /** workspace 分支 runner（AnswerService 实现或独立无 DSH 回退实例）。 */
  workspaceAnswer?: WorkspaceAnswerRunner;
  /**
   * 本次构建时是否拿到了 `SectionStore`（决定「重建新建了 index.db 后章节富化是否已生效」）。
   * 诚实字段：`false` 时 answer 关闭、`Gateway.fillMissingContent` 不补读（行为与 M1.1 一致）。
   */
  sectionsBound: boolean;
  /** Workspace-only DSH still participates in draining and disposal. */
  workspaceOnly?: ServiceHandles['answer'];
}

export interface AssembleComponentsDeps {
  dataDir: string;
  sections: SectionStore | undefined;
  error: (message: string) => void;
  /** 运行时 DSH profile 目录（`<dataDir>/dsh-profile`）。 */
  profileDir: string;
  info?: (message: string) => void;
  /** 测试注入：缺省 `buildGateway`。 */
  createGateway?: (input: AssembleInput) => GatewayRunner;
  /** 测试注入：缺省 `buildAnswerService`；显式返回 undefined = answer 关闭。 */
  createAnswer?: (input: AssembleInput & { gateway: GatewayRunner }) => DisposableAnswer | undefined;
  /** 测试注入：缺省 `createMemoryTools(config)`。 */
  createMemoryTools?: (config: AppConfig) => FederationTool[];
  /** T6/T7：跨热应用复用的 workspace 装配依赖。 */
  workspace?: WorkspaceRuntime;
}

/**
 * 由一份有效配置构造整套运行期句柄（T3 = 热应用 `H` 的唯一构造点）：
 * resolveGatewayScope → buildGateway → createMemoryTools → buildAnswerService（DSH 懒启动，不 boot）。
 * 纯构造、不写盘、不启动 DSH；任何失败原样抛出（由 T2 的 hot-apply 包成 EBUILD）。
 */
export function assembleComponents(
  config: AppConfig,
  deps: AssembleComponentsDeps,
): ServiceHandles {
  // 注意：这里保持逐处读 `deps.sections`（service 层传入的是 getter，求值 = 「当前已打开的库」）。
  // 不抽成局部变量：`tests/server-startup.test.ts` 的静态接线锁要求 `buildAnswerService(config, deps.sections, ...)`
  // 这一字面形状；且两次读取之间没有 await，抛错/换库都不可能发生在中间，语义等价。
  const scope = resolveGatewayScope(config, deps.error);
  const input: AssembleInput = {
    config,
    dataDir: deps.dataDir,
    sections: deps.sections,
    scope,
  };
  // 只构造裸 gateway：联邦 wrapper 由 HTTP 层安装一次（单层）。
  const gateway = deps.createGateway?.(input) ?? buildGateway(config, scope, deps.sections);
  const memoryTools = deps.createMemoryTools?.(config) ?? createMemoryTools(config);
  const llmRuntime = resolveDshLlmOptions(config, deps.dataDir, deps.profileDir);
  const answer = deps.createAnswer
    ? deps.createAnswer({ ...input, gateway })
    : buildAnswerService(
      config,
      deps.sections,
      gateway,
      deps.error,
      llmRuntime.dshHome,
      llmRuntime,
      deps.workspace,
    );
  const workspaceAnswer: WorkspaceAnswerRunner | undefined = (() => {
    if (answer !== undefined && typeof (answer as { answerWorkspace?: unknown }).answerWorkspace === 'function') {
      return answer as unknown as WorkspaceAnswerRunner;
    }
    if (deps.workspace === undefined) return undefined;
    return new WorkspaceAnswerService({
      gateway,
      sections: deps.sections,
      workspaces: deps.workspace.store,
      sources: () => resolveSources(config),
      codeGraph: deps.workspace.detector,
      codeGraphBackend: deps.workspace.codeGraph,
      grepBackend: deps.workspace.grep,
      maxAnswerChars: config.answer?.maxAnswerChars,
      topKDefault: config.answer?.candidateTopK ?? 15,
      log: deps.error,
    });
  })();
  return {
    config,
    gateway,
    ...(answer === undefined ? {} : (!deps.createAnswer && !input.sections ? { workspaceOnly: answer } : { answer })),
    memoryTools,
    ...(scope.defaultProject === undefined ? {} : { defaultProject: scope.defaultProject }),
    ...(workspaceAnswer === undefined ? {} : { workspaceAnswer }),
    sectionsBound: deps.sections !== undefined,
  };
}
