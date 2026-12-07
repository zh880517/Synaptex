#!/usr/bin/env node
import { existsSync } from 'node:fs';
import path from 'node:path';
import { dataDir, ensureDataDir, initConfig, loadConfig, resolveDefaultProject, resolveMemoryTools, resolveSources } from './config.js';
import { AnswerService } from './answer/service.js';
import { CitationVerifier } from './answer/citation-verifier.js';
import { DshAnswerer } from './answer/dsh-answerer.js';
import { buildGraph } from './graph/build.js';
import { GraphSignals } from './graph/signals.js';
import { GraphStore } from './graph/store.js';
import { runMcpStdio } from './mcp.js';
import { checkDsh } from './dsh/boot.js';
import { Gateway } from './gateway.js';
import { createHttpServer } from './http.js';
import { buildIndex } from './index/build.js';
import type { BuildIndexResult } from './index/build.js';
import { IndexStore } from './index/store.js';
import { OpenVikingClient } from './kb/openviking.js';
import { RuleExtractor } from './units/rule-extractor.js';
import { LlmExtractor } from './units/llm-extractor.js';
import { extractSections } from './units/pipeline.js';
import { UnitStore } from './units/store.js';
import type { UnitExtractor } from './units/pipeline.js';
import { buildFederatedGateway, closeMemoryTools, createMemoryTools } from './sources/index.js';
import type {
  AnswerMode,
  AppConfig,
  GatewayRunner,
  KbSource,
  KbSourceConfig,
  MemoryToolSource,
  SearchContext,
  SectionStore,
  SearchResponse,
  SourceScope,
} from './types.js';

const USAGE = `用法: synaptex <命令> [参数...]

命令:
  init               初始化配置文件（已存在则不改动）
  index              从 OpenViking 增量构建/刷新本地章节索引
  graph build        从 active units 构建本地 Engram 图（anchor/lexical/source 边）
  start              启动本地 HTTP 检索服务
  mcp                以 stdio MCP server 运行（供 Agent 接入）
  search <query...>  检索知识库并以 JSON 输出（--project <p>，--scopes project,global，--federation|--no-federation）
  answer <query...>  生成最小关键点答案（--mode fast|deep|auto，--top-k N，--project <p>，--scopes project,global）
  check              检查 OpenViking、索引与检索网关
  extract [--limit N] [--provider rule|llm] [--force] [--heading-regex <re>] [--uri-regex <re>] [--per-doc N] [--concurrency N]  从章节索引生成 draft units（staging）
  units <list|activate|reject> [id]  查看/激活/拒绝 staging units；支持 --all [--extractor]
  dsh-check          启动/释放内嵌 DSH 最小核心并列出关键服务`;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function indexPath(): string {
  return path.join(dataDir(), 'index.db');
}

function openIndex(): IndexStore | undefined {
  const file = indexPath();
  if (!existsSync(file)) return undefined;
  return new IndexStore(file);
}

function openUnits(): UnitStore | undefined {
  const file = unitsDbPath();
  if (!existsSync(file)) return undefined;
  return new UnitStore(file);
}

/** 按 source 构造独立 client：多 source 索引各自连自己的 baseUrl/kbUri。 */
function buildClientForSource(source: KbSourceConfig): OpenVikingClient {
  return new OpenVikingClient({ baseUrl: source.baseUrl, kbUri: source.kbUri });
}

interface GatewayScope {
  sources: KbSource[];
  defaultProject?: string;
}

/**
 * 由配置派生运行期 sources + defaultProject。
 * 必须用 `sources` 构造 Gateway：legacy `client` 分支忽略 context.project/scopes，
 * 继续用会让 project/scopes 过滤静默失效。只有 global source 时 defaultProject 为空并打 warning。
 */
function resolveGatewayScope(config: AppConfig): GatewayScope {
  const configured = resolveSources(config);
  const resolved = resolveDefaultProject(config, configured);
  if (resolved.warning) console.error(`[config] ${resolved.warning}`);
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

function buildGateway(
  config: AppConfig,
  scope: GatewayScope,
  sections?: SectionStore,
  units?: UnitStore,
  graph?: GraphSignals,
): Gateway {
  return new Gateway({
    sources: scope.sources,
    defaultProject: scope.defaultProject,
    config: config.gateway,
    sections,
    units,
    graph,
  });
}

/**
 * 取 flag 的取值：支持 `--flag=value` 与 `--flag value` 两种形式。
 * 空格分隔形式下，下一个 token 缺失或以 `--` 开头一律视为“缺少取值”——
 * 否则 `--project --scopes global q` 会把 `--scopes` 当成 project 值、把 `global q` 当成
 * query 并 exit 0。`=` 形式维持“非空即接受”，取值合法性由调用方校验。
 */
function flagValue(arg: string, next: string | undefined, flag: string): string | undefined {
  if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  if (next === undefined || next.startsWith('--')) return undefined;
  return next;
}

/** 解析 `--scopes project,global`：逐项校验并去重；非法返回 undefined。 */
function parseScopesArg(raw: string | undefined): SourceScope[] | undefined {
  if (raw === undefined) return undefined;
  const scopes: SourceScope[] = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (value !== 'project' && value !== 'global') return undefined;
    if (!scopes.includes(value)) scopes.push(value);
  }
  return scopes.length > 0 ? scopes : undefined;
}

/** 组装可选检索上下文；project/scopes/federation 都未给出时返回 undefined，保持旧 CLI 调用形状。 */
function toSearchContext(
  project: string | undefined,
  scopes: readonly SourceScope[] | undefined,
  federation?: boolean,
): SearchContext | undefined {
  if (project === undefined && scopes === undefined && federation === undefined) return undefined;
  return {
    ...(project === undefined ? {} : { project }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(federation === undefined ? {} : { federation }),
  };
}

/**
 * 构造检索用网关：只有配置了记忆工具（tools 非空）才包 FederatedGateway。
 * `enabled` 取 config.federation.enabled；命令行的 --federation/--no-federation 通过
 * `context.federation` 覆盖（请求显式值优先，见 plan §2.3）。
 */
function buildFederatedSearchGateway(
  config: AppConfig,
  gateway: GatewayRunner,
  tools: readonly MemoryToolSource[],
  defaultProject: string | undefined,
): GatewayRunner {
  if (tools.length === 0) return gateway;
  const resolved = resolveMemoryTools(config);
  return buildFederatedGateway(gateway, tools, {
    enabled: resolved.enabled,
    maxRefs: resolved.maxRefs,
    perToolLimit: resolved.perToolLimit,
    timeoutMs: resolved.timeoutMs,
    ...(defaultProject === undefined ? {} : { defaultProject }),
    warn: (message) => console.error(message),
  });
}

/** 配置了记忆工具才多打一行诊断（关闭态无新日志；JSON 命令不打印到 stdout）。 */
function logFederationBanner(
  config: AppConfig,
  tools: readonly MemoryToolSource[],
  log: (message: string) => void,
): void {
  if (tools.length === 0) return;
  const resolved = resolveMemoryTools(config);
  const transportById = new Map(resolved.tools.map((tool) => [tool.id, tool.transport ?? 'http']));
  const list = tools.map((tool) => `${tool.id}:${transportById.get(tool.id) ?? 'http'}`).join(',');
  log(`[federation] tools=${list} enabled=${resolved.enabled}`);
}

function experimentsEnabled(config: AppConfig): boolean {
  return (config.gateway.unitWeight ?? 0) > 0 || (config.gateway.graphWeight ?? 0) > 0;
}

function openGraph(config: AppConfig, units: UnitStore | undefined): GraphSignals | undefined {
  if (!units || !((config.gateway.graphWeight ?? 0) > 0)) return undefined;
  const store = new GraphStore(unitsDbPath());
  try {
    if (store.count() === 0) return undefined;
    const edges = store.load();
    const signals = new GraphSignals(units.listActive(), edges, config.gateway.graphWeight ?? 0);
    return signals;
  } finally {
    store.close();
  }
}

function buildAnswerService(
  config: AppConfig,
  sections: SectionStore | undefined,
  gateway: Gateway,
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
  const log = (message: string) => console.error(`[answer] ${message}`);
  const common = {
    model: config.llm.model,
    gateway,
    sections,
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

function commandInit(): number {
  const { created, path: file } = initConfig();
  console.log(`配置路径: ${file}`);
  console.log(`状态: ${created ? '已新建默认配置' : '已存在，未改动'}`);
  return 0;
}

async function commandGraphBuild(): Promise<number> {
  const store = new UnitStore(unitsDbPath());
  const graphStore = new GraphStore(unitsDbPath());
  try {
    const units = store.list(undefined, 100_000);
    const result = buildGraph(units, graphStore);
    console.log(
      `图构建完成: units=${result.units} edges=${result.edges} anchor=${result.byKind.anchor} lexical=${result.byKind.lexical} source=${result.byKind.source}`,
    );
    return 0;
  } finally {
    graphStore.close();
    store.close();
  }
}

async function commandGraph(args: string[]): Promise<number> {
  if (args[0] !== 'build') {
    console.error('用法: synaptex graph build');
    return 2;
  }
  return commandGraphBuild();
}

async function commandIndex(): Promise<number> {
  ensureDataDir();
  const config = loadConfig();
  const sources = resolveSources(config);
  const enabled = sources.filter((source) => source.enabled);
  if (enabled.length === 0) {
    console.error('配置没有 enabled source，索引未执行');
    return 1;
  }
  const store = new IndexStore(indexPath());
  const multi = sources.length > 1;
  console.log(`索引文件: ${indexPath()}`);
  if (!multi) {
    // 旧单 KB 配置：输出与 M1.1 保持一致。
    console.log(`KB: ${enabled[0]?.kbUri}`);
  } else {
    console.log(
      `sources: ${enabled.map((source) => `${source.id}(${source.kbUri}, project=${source.project}, scope=${source.scope})`).join(' | ')}`,
    );
  }
  const totals = { total: 0, indexed: 0, skipped: 0, removed: 0, failed: 0 };
  const sourceFailures: string[] = [];
  try {
    for (const source of enabled) {
      const prefix = multi ? `[${source.id}] ` : '';
      if (multi) {
        console.log(`${prefix}开始: ${source.baseUrl} kbUri=${source.kbUri} project=${source.project} scope=${source.scope}`);
      }
      let result: BuildIndexResult;
      try {
        result = await buildIndex(buildClientForSource(source), store, {
          sourceId: source.id,
          project: source.project,
          concurrency: 4,
          onProgress: ({ done, total, uri, skipped, failed }) => {
            if (done % 20 === 0 || done === total) {
              const status = failed ? 'FAILED' : skipped ? 'skip' : 'indexed';
              console.log(`${prefix}[${done}/${total}] ${status} ${uri}`);
            }
          },
        });
      } catch (error) {
        // 单 source 保持旧行为（顶层 fatal 输出）；多 source 记录后继续其余 source。
        if (!multi) throw error;
        sourceFailures.push(`${source.id}: ${errorMessage(error)}`);
        console.error(`${prefix}失败: ${errorMessage(error)}`);
        continue;
      }
      totals.total += result.total;
      totals.indexed += result.indexed;
      totals.skipped += result.skipped;
      totals.removed += result.removed;
      totals.failed += result.failed.length;
      // 单 source 的聚合行在循环后统一打印（与 M1.1 逐字一致），多 source 逐 source 打印。
      if (multi) {
        console.log(
          `${prefix}索引完成: total=${result.total} indexed=${result.indexed} skipped=${result.skipped} removed=${result.removed} failed=${result.failed.length} documents=${result.documents} sections=${result.sections}`,
        );
      }
      for (const failure of result.failed.slice(0, 10)) {
        console.log(`${prefix}失败: ${failure.uri}: ${failure.error}`);
      }
    }
    if (!multi) {
      // 旧单 KB 输出：聚合行与原 `索引完成` 逐字一致（单 source 时各值相同）。
      console.log(
        `索引完成: total=${totals.total} indexed=${totals.indexed} skipped=${totals.skipped} removed=${totals.removed} failed=${totals.failed} documents=${store.counts().documents} sections=${store.counts().sections}`,
      );
    }
    if (sourceFailures.length > 0 || totals.failed > 0) {
      console.error('有 source 索引失败，跳过清理未配置 source');
      return 1;
    }
    // 全部 source 成功后才 prune 未配置 source 的旧文档。
    const removedSources = store.deleteSourcesNotIn(sources.map((source) => source.id));
    if (multi || removedSources > 0) {
      console.log(`清理未配置 source: 删除 ${removedSources} 文档`);
    }
    return 0;
  } finally {
    store.close();
  }
}

async function commandStart(): Promise<number> {
  ensureDataDir();
  const config = loadConfig();
  // 只有 global source 时无 project 上下文：resolveGatewayScope 会显式 warning，不静默。
  const scope = resolveGatewayScope(config);
  const store = openIndex();
  const units = experimentsEnabled(config) ? openUnits() : undefined;
  const graph = openGraph(config, units);
  const gateway = buildGateway(config, scope, store, units, graph);
  // 记忆工具由配置派生：非空时 HTTP 层自动包 FederatedGateway（/api/search）；answer 仍用裸 gateway。
  const memoryTools = createMemoryTools(config);
  const answer = buildAnswerService(config, store, gateway);
  const server = createHttpServer({
    gateway,
    config,
    index: store,
    answer,
    memoryTools,
    ...(scope.defaultProject === undefined ? {} : { defaultProject: scope.defaultProject }),
  });

  const listenError = await new Promise<Error | null>((resolve) => {
    server.once('error', (err: Error) => resolve(err));
    server.listen(config.server.port, config.server.host, () => resolve(null));
  });
  if (listenError) {
    store?.close();
    units?.close();
    await closeMemoryTools(memoryTools);
    console.error(`服务启动失败: ${errorMessage(listenError)}`);
    return 1;
  }

  const address = server.address();
  const boundHost =
    typeof address === 'object' && address !== null ? address.address : config.server.host;
  const boundPort =
    typeof address === 'object' && address !== null ? address.port : config.server.port;
  const displayHost = boundHost === '::' || boundHost === '0.0.0.0' ? '127.0.0.1' : boundHost;

  console.log(`Synaptex 已启动: http://${displayHost}:${boundPort}`);
  console.log(
    `OpenViking: ${config.openviking.baseUrl} (kbUri=${config.openviking.kbUri}, project=${config.openviking.project})`,
  );
  console.log(`索引: ${store ? `${store.counts().documents} docs / ${store.counts().sections} sections` : '未构建（实时查 OpenViking）'}`);
  if (units) {
    const counts = units.counts();
    console.log(`units: draft=${counts.draft} active=${counts.active} rejected=${counts.rejected}`);
  }
  console.log(`graph: ${graph ? 'on' : 'off'}`);
  console.log(`LLM answer: ${answer ? `on (DSH/${config.llm?.model ?? 'unknown'})` : 'off（/api/answer 需要 LLM key）'}`);
  logFederationBanner(config, memoryTools, (message) => console.log(message));
  console.log('按 Ctrl+C 停止');

  return await new Promise<number>((resolve) => {
    let closing = false;
    const shutdown = (signal: string): void => {
      if (closing) return;
      closing = true;
      console.log(`\n收到 ${signal}，正在关闭服务…`);
      server.close((err?: Error) => {
        void (async () => {
          try { store?.close(); } catch { /* ignore */ }
          try { units?.close(); } catch { /* ignore */ }
          // 关闭记忆工具适配器（MCP Client/子进程）；server 'close' 事件也会触发，幂等。
          await closeMemoryTools(memoryTools);
          try { await answer?.dispose(); } catch { /* ignore */ }
          if (err) {
            console.error(`关闭失败: ${errorMessage(err)}`);
            resolve(1);
            return;
          }
          resolve(0);
        })();
      });
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
  });
}

async function commandSearch(args: string[]): Promise<number> {
  let project: string | undefined;
  let scopes: SourceScope[] | undefined;
  let federation: boolean | undefined;
  const words: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (typeof arg !== 'string') continue;
    if (arg === '--project' || arg.startsWith('--project=')) {
      const value = flagValue(arg, args[i + 1], '--project')?.trim();
      if (!value) {
        console.error('--project 缺少取值');
        return 2;
      }
      project = value;
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--scopes' || arg.startsWith('--scopes=')) {
      const parsed = parseScopesArg(flagValue(arg, args[i + 1], '--scopes'));
      if (!parsed) {
        console.error('--scopes 需为 project,global 的组合');
        return 2;
      }
      scopes = parsed;
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--federation' || arg.startsWith('--federation=')) {
      // 布尔开关：裸 `--federation` = true；`--federation=true|false` 显式取值；其它值 exit 2。
      const raw = arg.includes('=') ? arg.slice('--federation='.length) : 'true';
      if (raw !== 'true' && raw !== 'false') {
        console.error('--federation 需为 true/false');
        return 2;
      }
      federation = raw === 'true';
    } else if (arg === '--no-federation') {
      federation = false;
    } else if (arg.startsWith('--no-federation=')) {
      console.error('--no-federation 不接受取值');
      return 2;
    } else {
      words.push(arg);
    }
  }
  const query = words.join(' ').trim();
  if (!query) {
    console.error(
      '用法: synaptex search <query...> [--project <p>] [--scopes project,global] [--federation|--no-federation]',
    );
    return 2;
  }
  const context = toSearchContext(project, scopes, federation);
  const config = loadConfig();
  const scope = resolveGatewayScope(config);
  const store = openIndex();
  const units = experimentsEnabled(config) ? openUnits() : undefined;
  const graph = openGraph(config, units);
  const bareGateway = buildGateway(config, scope, store, units, graph);
  const memoryTools = createMemoryTools(config);
  const gateway = buildFederatedSearchGateway(config, bareGateway, memoryTools, scope.defaultProject);
  try {
    const response = await gateway.search(query, undefined, context);
    console.log(JSON.stringify(response, null, 2));
    return 0;
  } catch (err) {
    console.error(`检索失败: ${errorMessage(err)}`);
    return 1;
  } finally {
    store?.close();
    units?.close();
    await closeMemoryTools(memoryTools);
  }
}

async function commandAnswer(args: string[]): Promise<number> {
  let mode: AnswerMode | undefined;
  let topK: number | undefined;
  let project: string | undefined;
  let scopes: SourceScope[] | undefined;
  const words: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (typeof arg !== 'string') continue;
    if (arg === '--mode' || arg.startsWith('--mode=')) {
      const raw = arg.includes('=') ? arg.slice('--mode='.length) : args[i + 1];
      if (raw !== 'fast' && raw !== 'deep' && raw !== 'auto') {
        console.error('--mode 需为 fast/deep/auto');
        return 2;
      }
      mode = raw;
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--top-k' || arg.startsWith('--top-k=')) {
      const raw = arg.includes('=') ? arg.slice('--top-k='.length) : args[i + 1];
      topK = Number.parseInt(raw ?? '', 10);
      if (!Number.isInteger(topK) || topK < 1 || topK > 50) {
        console.error('--top-k 需为 1..50');
        return 2;
      }
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--project' || arg.startsWith('--project=')) {
      const value = flagValue(arg, args[i + 1], '--project')?.trim();
      if (!value) {
        console.error('--project 缺少取值');
        return 2;
      }
      project = value;
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--scopes' || arg.startsWith('--scopes=')) {
      const parsed = parseScopesArg(flagValue(arg, args[i + 1], '--scopes'));
      if (!parsed) {
        console.error('--scopes 需为 project,global 的组合');
        return 2;
      }
      scopes = parsed;
      if (!arg.includes('=')) i += 1;
    } else {
      words.push(arg);
    }
  }
  const query = words.join(' ').trim();
  if (!query) {
    console.error(
      '用法: synaptex answer <query...> [--mode fast|deep|auto] [--top-k N] [--project <p>] [--scopes project,global]',
    );
    return 2;
  }
  const context = toSearchContext(project, scopes);
  const config = loadConfig();
  const scope = resolveGatewayScope(config);
  const store = openIndex();
  if (!store) {
    console.error('没有章节索引，请先运行 synaptex index');
    return 1;
  }
  const units = experimentsEnabled(config) ? openUnits() : undefined;
  const graph = openGraph(config, units);
  const gateway = buildGateway(config, scope, store, units, graph);
  const answer = buildAnswerService(config, store, gateway);
  if (!answer) {
    store.close();
    units?.close();
    console.error('LLM/DSH 未配置：需要 llm 配置且对应 apiKeyEnv 已设置');
    return 1;
  }
  try {
    const result = await answer.answer(query, topK, mode, context);
    console.log(JSON.stringify(result, null, 2));
    return result.degraded && result.answer.points.length === 0 ? 1 : 0;
  } catch (error) {
    console.error(`生成答案失败: ${errorMessage(error)}`);
    return 1;
  } finally {
    store.close();
    units?.close();
    await answer.dispose();
  }
}

async function commandMcp(): Promise<number> {
  const config = loadConfig();
  const scope = resolveGatewayScope(config);
  const store = openIndex();
  if (!store) {
    console.error('没有章节索引，请先运行 synaptex index');
    return 1;
  }
  const units = experimentsEnabled(config) ? openUnits() : undefined;
  const graph = openGraph(config, units);
  const bareGateway = buildGateway(config, scope, store, units, graph);
  // 记忆工具：仅 search 用联邦 wrapper；answer 仍用裸 gateway（Q11：答案/citation 以 KB 为准）。
  const memoryTools = createMemoryTools(config);
  const gateway = buildFederatedSearchGateway(config, bareGateway, memoryTools, scope.defaultProject);
  const answer = buildAnswerService(config, store, bareGateway);
  let server: Awaited<ReturnType<typeof runMcpStdio>> | undefined;
  try {
    server = await runMcpStdio({ gateway, sections: store, answer });
    logFederationBanner(config, memoryTools, (message) => console.error(message));
    console.error(`[synaptex] MCP stdio 已启动（search${answer ? ' / answer' : ''} / expand）`);
    return await new Promise<number>((resolve) => {
      let closing = false;
      const shutdown = (): void => {
        if (closing) return;
        closing = true;
        void (async () => {
          try { await server?.close(); } catch { /* ignore */ }
          try { store.close(); } catch { /* ignore */ }
          try { units?.close(); } catch { /* ignore */ }
          await closeMemoryTools(memoryTools);
          try { await answer?.dispose(); } catch { /* ignore */ }
          resolve(0);
        })();
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
  } catch (error) {
    console.error(`MCP 启动失败: ${errorMessage(error)}`);
    store.close();
    units?.close();
    await closeMemoryTools(memoryTools);
    if (answer) await answer.dispose();
    return 1;
  }
}

async function commandCheck(): Promise<number> {
  const config = loadConfig();
  const scope = resolveGatewayScope(config);
  const base = config.openviking.baseUrl.replace(/\/+$/, '');

  let healthOk = false;
  let healthError: string | undefined;
  let healthStatus: string | undefined;
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      healthOk = true;
      const text = await res.text();
      try {
        const json = JSON.parse(text) as { status?: unknown };
        if (typeof json.status === 'string') healthStatus = json.status;
      } catch {
        // 非 JSON 响应也算健康，只是不展示 status
      }
    } else {
      healthError = `HTTP ${res.status}`;
    }
  } catch (err) {
    healthError = errorMessage(err);
  }
  const healthDetail = healthOk
    ? `ok${healthStatus ? ` (status=${healthStatus})` : ''}`
    : `失败${healthError ? `: ${healthError}` : ''}`;
  console.log(`OpenViking 健康检查: ${healthDetail} (${base}/health)`);

  const store = openIndex();
  if (store) {
    const counts = store.counts();
    console.log(`索引: ${counts.documents} documents / ${counts.sections} sections`);
  } else {
    console.log(`索引: 未构建（将实时查 OpenViking）；可先运行 synaptex index`);
  }
  const units = openUnits();
  if (units) {
    const counts = units.counts();
    console.log(`units: draft=${counts.draft} active=${counts.active} rejected=${counts.rejected}`);
  }
  const graph = openGraph(config, units);
  console.log(`graph: ${graph ? 'on' : 'off'}`);

  let response: SearchResponse | undefined;
  let gatewayError: string | undefined;
  try {
    response = await buildGateway(config, scope, store, units, graph).search('技能施法主链路');
  } catch (err) {
    gatewayError = errorMessage(err);
  } finally {
    store?.close();
    units?.close();
  }

  if (!response) {
    console.log(`Gateway 检索: 失败: ${gatewayError ?? 'unknown error'}`);
    return 1;
  }
  console.log(
    `Gateway 检索: degraded=${response.degraded} results=${response.results.length} latency=${response.latencyMs}ms`,
  );
  if (response.error) console.log(`Gateway 错误: ${response.error}`);

  if (!healthOk) return 1;
  if (response.degraded) return 1;
  console.log('检查通过');
  return 0;
}

function unitsDbPath(): string {
  return path.join(dataDir(), 'units.db');
}

async function commandExtract(args: string[]): Promise<number> {
  let limit: number | undefined;
  let provider: 'rule' | 'llm' = 'rule';
  let force = false;
  let headingPattern: string | undefined;
  let uriPattern: string | undefined;
  let perDoc: number | undefined;
  let concurrency = 1;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--force') {
      force = true;
    } else if (arg === '--concurrency' || arg?.startsWith('--concurrency=')) {
      const raw = arg.includes('=') ? arg.slice('--concurrency='.length) : args[i + 1];
      concurrency = Number.parseInt(raw ?? '', 10);
      if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
        console.error('--concurrency 需为 1..8 的整数');
        return 2;
      }
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--heading-regex' || arg?.startsWith('--heading-regex=')) {
      headingPattern = arg.includes('=') ? arg.slice('--heading-regex='.length) : args[i + 1];
      if (!headingPattern) { console.error('--heading-regex 缺少取值'); return 2; }
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--uri-regex' || arg?.startsWith('--uri-regex=')) {
      uriPattern = arg.includes('=') ? arg.slice('--uri-regex='.length) : args[i + 1];
      if (!uriPattern) { console.error('--uri-regex 缺少取值'); return 2; }
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--per-doc' || arg?.startsWith('--per-doc=')) {
      const raw = arg.includes('=') ? arg.slice('--per-doc='.length) : args[i + 1];
      perDoc = Number.parseInt(raw ?? '', 10);
      if (!Number.isInteger(perDoc) || perDoc < 1) { console.error('--per-doc 需为正整数'); return 2; }
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--limit' || arg?.startsWith('--limit=')) {
      const raw = arg.includes('=') ? arg.slice('--limit='.length) : args[i + 1];
      if (raw === undefined) { console.error('--limit 缺少取值'); return 2; }
      limit = Number.parseInt(raw, 10);
      if (!Number.isInteger(limit) || limit < 0) { console.error('--limit 需为非负整数'); return 2; }
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--provider' || arg?.startsWith('--provider=')) {
      const raw = arg.includes('=') ? arg.slice('--provider='.length) : args[i + 1];
      if (raw !== 'rule' && raw !== 'llm') { console.error('--provider 需为 rule/llm'); return 2; }
      provider = raw;
      if (!arg.includes('=')) i += 1;
    } else {
      console.error(`未知参数: ${arg}`);
      return 2;
    }
  }
  const index = openIndex();
  if (!index) {
    console.error('没有章节索引，请先运行 synaptex index');
    return 1;
  }
  const config = loadConfig();
  const store = new UnitStore(unitsDbPath());
  try {
    let extractor: UnitExtractor;
    if (provider === 'llm') {
      const llm = config.llm;
      if (!llm) { console.error('配置缺少 llm 段'); return 1; }
      const apiKey = process.env[llm.apiKeyEnv]?.trim();
      if (!apiKey) {
        console.error(`环境变量 ${llm.apiKeyEnv} 未设置；请配置 LLM key 或改用 --provider rule`);
        return 1;
      }
      extractor = new LlmExtractor({ baseUrl: llm.baseUrl, model: llm.model, apiKey });
    } else {
      extractor = new RuleExtractor();
    }
    const sections = (() => {
      let all = index.listSections(headingPattern || uriPattern ? undefined : limit);
      if (headingPattern) {
        let regex: RegExp;
        try { regex = new RegExp(headingPattern); } catch (error) {
          console.error(`--heading-regex 非法: ${errorMessage(error)}`);
          return [];
        }
        all = all.filter((section) => regex.test(section.heading));
      }
      if (uriPattern) {
        let regex: RegExp;
        try { regex = new RegExp(uriPattern); } catch (error) {
          console.error(`--uri-regex 非法: ${errorMessage(error)}`);
          return [];
        }
        all = all.filter((section) => regex.test(section.uri));
      }
      if (perDoc !== undefined) {
        const counts = new Map<string, number>();
        all = all.filter((section) => {
          const used = counts.get(section.uri) ?? 0;
          if (used >= perDoc) return false;
          counts.set(section.uri, used + 1);
          return true;
        });
      }
      if (limit !== undefined) all = all.slice(0, limit);
      return all;
    })();
    if ((headingPattern || uriPattern || perDoc !== undefined) && sections.length === 0) {
      console.error('提纯过滤条件未匹配任何 section');
      return 1;
    }
    console.log(`提取器: ${extractor.name}${provider === 'rule' ? '（fallback）' : ` (${config.llm?.model ?? 'unknown'})`}`);
    console.log(`sections: ${sections.length} -> ${unitsDbPath()}`);
    const stats = await extractSections(sections, store, extractor, {
      project: config.openviking.project,
      scope: 'project',
      limit,
      force,
      concurrency,
      onProgress: ({ done, total, created, skipped }) => {
        if (done % 20 === 0 || done === total) {
          console.log(`[${done}/${total}] ${skipped ? 'skip' : created ? 'created' : 'updated'}`);
        }
      },
    });
    console.log(
      `提取完成: sections=${stats.sections} created=${stats.created} updated=${stats.updated} skipped=${stats.skipped} units=${stats.units} failed=${stats.failed.length}`,
    );
    for (const failure of stats.failed.slice(0, 10)) {
      console.log(`失败: ${failure.uri}#${failure.heading}: ${failure.error}`);
    }
    const counts = store.counts();
    console.log(`staging: draft=${counts.draft} active=${counts.active} rejected=${counts.rejected}`);
    return stats.failed.length === 0 ? 0 : 1;
  } finally {
    store.close();
    index.close();
  }
}

async function commandUnits(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list';
  const store = new UnitStore(unitsDbPath());
  try {
    if (sub === 'list') {
      let status: 'draft' | 'active' | 'rejected' | undefined;
      for (let i = 1; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === '--status') {
          const value = args[i + 1];
          if (value !== 'draft' && value !== 'active' && value !== 'rejected') {
            console.error('--status 需为 draft/active/rejected');
            return 2;
          }
          status = value;
          i += 1;
        } else if (arg?.startsWith('--status=')) {
          const value = arg.slice('--status='.length);
          if (value !== 'draft' && value !== 'active' && value !== 'rejected') {
            console.error('--status 需为 draft/active/rejected');
            return 2;
          }
          status = value;
        } else {
          console.error(`未知参数: ${arg}`);
          return 2;
        }
      }
      const counts = store.counts();
      console.log(`staging: draft=${counts.draft} active=${counts.active} rejected=${counts.rejected}`);
      for (const unit of store.list(status, 100)) {
        console.log(`${unit.id}\t${unit.status}\t${unit.type}\t${unit.triggerWhen}\t${unit.spikeSummary}`);
      }
      return 0;
    }
    if (sub === 'activate' || sub === 'reject') {
      const status = sub === 'activate' ? 'active' : 'rejected';
      const first = args[1];
      if (first === '--all') {
        let extractor: string | undefined;
        for (let i = 2; i < args.length; i += 1) {
          const arg = args[i];
          if (arg === '--extractor' || arg?.startsWith('--extractor=')) {
            extractor = arg.includes('=') ? arg.slice('--extractor='.length) : args[i + 1];
            if (!extractor) { console.error('--extractor 缺少取值'); return 2; }
            if (!arg.includes('=')) i += 1;
          } else {
            console.error(`未知参数: ${arg}`);
            return 2;
          }
        }
        const targets = store.list('draft', 100_000).filter((unit) => !extractor || unit.extractor === extractor);
        for (const unit of targets) store.setStatus(unit.id, status);
        console.log(`${sub} --all: ${targets.length} units${extractor ? ` (extractor=${extractor})` : ''}`);
        return 0;
      }
      const id = args[1];
      if (!id) {
        console.error(`用法: synaptex units ${sub} <id> | --all [--extractor <name>]`);
        return 2;
      }
      const ok = store.setStatus(id, status);
      if (!ok) {
        console.error(`unit 不存在: ${id}`);
        return 1;
      }
      console.log(`${sub}: ${id}`);
      return 0;
    }
    console.error(`未知 units 子命令: ${sub}`);
    return 2;
  } finally {
    store.close();
  }
}

async function commandDshCheck(): Promise<number> {
  try {
    const { services } = await checkDsh();
    console.log(`DSH boot/释放: ok`);
    for (const [name, available] of Object.entries(services)) {
      console.log(`  ${name}: ${available ? 'ok' : 'missing'}`);
    }
    return Object.values(services).every(Boolean) ? 0 : 1;
  } catch (err) {
    console.error(`DSH 检查失败: ${errorMessage(err)}`);
    return 1;
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'init':
      return commandInit();
    case 'index':
      return await commandIndex();
    case 'graph':
      return await commandGraph(rest);
    case 'start':
      return await commandStart();
    case 'mcp':
      return await commandMcp();
    case 'search':
      return await commandSearch(rest);
    case 'answer':
      return await commandAnswer(rest);
    case 'check':
      return await commandCheck();
    case 'extract':
      return await commandExtract(rest);
    case 'units':
      return await commandUnits(rest);
    case 'dsh-check':
      return await commandDshCheck();
    case undefined:
      console.error(USAGE);
      return 2;
    default:
      console.error(`未知命令: ${command}\n`);
      console.error(USAGE);
      return 2;
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error(`fatal: ${errorMessage(err)}`);
  process.exitCode = 1;
}
