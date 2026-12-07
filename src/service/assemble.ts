/**
 * 运行期组件装配（从 `src/cli.ts` 机械搬迁，行为逐字保留）：
 * config → Gateway scope / 裸 Gateway / 按 source 的 client / AnswerService。
 *
 * 这些 helper 是 T1 之后唯一的装配实现：CLI 命令与 `startService` 都从这里取，
 * 不再各自复制一份。
 */
import { resolveDefaultProject, resolveSources } from '../config.js';
import { AnswerService } from '../answer/service.js';
import { CitationVerifier } from '../answer/citation-verifier.js';
import { DshAnswerer } from '../answer/dsh-answerer.js';
import { Gateway } from '../gateway.js';
import { OpenVikingClient } from '../kb/openviking.js';
import type {
  AppConfig,
  GatewayRunner,
  KbSource,
  KbSourceConfig,
  SectionStore,
} from '../types.js';

/** 按 source 构造独立 client：多 source 索引各自连自己的 baseUrl/kbUri。 */
export function buildClientForSource(source: KbSourceConfig): OpenVikingClient {
  return new OpenVikingClient({ baseUrl: source.baseUrl, kbUri: source.kbUri });
}

export interface GatewayScope {
  sources: KbSource[];
  defaultProject?: string;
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
      project: source.project,
      scope: source.scope,
      client: buildClientForSource(source),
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
 * - 无 `sections` 或无 `config.llm` → undefined（answer 关闭，/api/answer 503）；
 * - 对应 `apiKeyEnv` 环境变量为空 → undefined（不触发 DSH boot）；
 * - `logLine` 收到整行（含 `[answer] ` 前缀），缺省写 stderr → 行为与 CLI 原实现一致。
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
): AnswerService | undefined {
  if (!sections || !config.llm) return undefined;
  const apiKey = process.env[config.llm.apiKeyEnv]?.trim();
  if (!apiKey) return undefined;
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
    model: config.llm.model,
    gateway,
    sections,
    ...(dshHome === undefined ? {} : { dshHome }),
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
      model: config.llm.model,
      apiKey,
      timeoutMs: Math.min(30_000, answerConfig.timeoutMs),
    })
    : undefined;
  return new AnswerService({
    gateway,
    sections,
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
    log,
  });
}
