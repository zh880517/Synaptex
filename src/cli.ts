#!/usr/bin/env node
import { dataDir, defaultConfig, ensureDataDir, initConfig, loadConfig, resolveSources } from './config.js';
import { runMcpStdio } from './mcp.js';
import { checkDsh } from './dsh/boot.js';
import { prepareDshRuntime } from './settings/llm-profile.js';
import type { PreparedDshRuntime } from './settings/llm-profile.js';
import {
  buildAnswerService,
  buildClientForSource,
  buildFederatedSearchGateway,
  buildGateway,
  indexPath,
  logFederationBanner,
  openIndex,
  resolveGatewayScope,
  startService,
  waitForShutdownSignals,
} from './service/index.js';
import type { ServiceHandle } from './service/index.js';
import { buildIndex } from './index/build.js';
import type { BuildIndexResult } from './index/build.js';
import { IndexStore } from './index/store.js';
import { closeMemoryTools, createMemoryTools } from './sources/index.js';
import type {
  AnswerMode,
  AppConfig,
  SearchContext,
  SearchResponse,
  SourceScope,
} from './types.js';

const USAGE = `用法: synaptex <命令> [参数...]

命令:
  init               初始化配置文件（已存在则不改动）
  index              从 OpenViking 增量构建/刷新本地章节索引
  start              启动本地 HTTP 检索服务
  mcp                以 stdio MCP server 运行（供 Agent 接入）
  search <query...>  检索知识库并以 JSON 输出（--project <p>，--scopes project,global，--federation|--no-federation）
  answer <query...>  生成最小关键点答案（--mode fast|deep|auto，--top-k N，--project <p>，--scopes project,global）
  check              检查 OpenViking、索引与检索网关
  dsh-check          启动/释放内嵌 DSH 最小核心并列出关键服务`;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

function commandInit(): number {
  const { created, path: file } = initConfig();
  console.log(`配置路径: ${file}`);
  console.log(`状态: ${created ? '已新建默认配置' : '已存在，未改动'}`);
  return 0;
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
  const store = new IndexStore(indexPath(dataDir()));
  const multi = sources.length > 1;
  console.log(`索引文件: ${indexPath(dataDir())}`);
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
  // 唯一装配路径：与 `node dist/src/server/main.js` 共用 startService（无第二套 bootstrap）。
  let service: ServiceHandle;
  try {
    service = await startService({
      info: (message) => console.log(message),
      error: (message) => console.error(message),
    });
  } catch (err) {
    console.error(errorMessage(err));
    return 1;
  }
  console.log('按 Ctrl+C 停止');
  return waitForShutdownSignals(service.close, { info: (message) => console.log(message) });
}

/**
 * 准备运行时 DSH profile（渲染 + `Config()` 校验）：CLI `answer`/`mcp`/`dsh-check` 与 `startService`
 * 共用同一事实源（I-6：不再回落到包内 profile）。`llm` 缺省时用内置默认配置兜底。
 */
async function prepareCliDshRuntime(config: AppConfig): Promise<PreparedDshRuntime | undefined> {
  const llm = config.llm ?? defaultConfig().llm;
  if (llm === undefined) return undefined;
  return prepareDshRuntime({ config, dataDir: dataDir(), llm });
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
  const store = openIndex(dataDir());
  const bareGateway = buildGateway(config, scope, store);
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
  const store = openIndex(dataDir());
  if (!store) {
    console.error('没有章节索引，请先运行 synaptex index');
    return 1;
  }
  const gateway = buildGateway(config, scope, store);
  // I-6：用当前设置渲染的运行时 profile（含 Config() 校验），不再回落到包内 profile。
  let prepared: PreparedDshRuntime | undefined;
  try {
    prepared = await prepareCliDshRuntime(config);
  } catch (error) {
    store.close();
    console.error(`运行时 DSH profile 生成失败: ${errorMessage(error)}`);
    return 1;
  }
  const answer = prepared === undefined
    ? undefined
    : buildAnswerService(config, store, gateway, undefined, prepared.llm.dshHome, prepared.llm);
  if (!answer) {
    store.close();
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
    await answer.dispose();
  }
}

async function commandMcp(): Promise<number> {
  const config = loadConfig();
  const scope = resolveGatewayScope(config);
  const store = openIndex(dataDir());
  if (!store) {
    console.error('没有章节索引，请先运行 synaptex index');
    return 1;
  }
  const bareGateway = buildGateway(config, scope, store);
  // 记忆工具：仅 search 用联邦 wrapper；answer 仍用裸 gateway（Q11：答案/citation 以 KB 为准）。
  const memoryTools = createMemoryTools(config);
  const gateway = buildFederatedSearchGateway(config, bareGateway, memoryTools, scope.defaultProject);
  // I-6：CLI `mcp` 的 answer 也走运行时 profile；profile 生成失败只关 answer（检索仍可用，错误可见）。
  let prepared: PreparedDshRuntime | undefined;
  try {
    prepared = await prepareCliDshRuntime(config);
  } catch (error) {
    console.error(`[synaptex] 运行时 DSH profile 生成失败，answer 关闭: ${errorMessage(error)}`);
  }
  const answer = prepared === undefined
    ? undefined
    : buildAnswerService(config, store, bareGateway, undefined, prepared.llm.dshHome, prepared.llm);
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

  const store = openIndex(dataDir());
  if (store) {
    const counts = store.counts();
    console.log(`索引: ${counts.documents} documents / ${counts.sections} sections`);
  } else {
    console.log(`索引: 未构建（将实时查 OpenViking）；可先运行 synaptex index`);
  }

  let response: SearchResponse | undefined;
  let gatewayError: string | undefined;
  try {
    response = await buildGateway(config, scope, store).search('技能施法主链路');
  } catch (err) {
    gatewayError = errorMessage(err);
  } finally {
    store?.close();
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

async function commandDshCheck(): Promise<number> {
  const config = loadConfig();
  // I-6：显式用运行时渲染的 profile（与 startService 同一事实源），不再用包内 profile。
  let prepared: PreparedDshRuntime | undefined;
  try {
    prepared = await prepareCliDshRuntime(config);
  } catch (error) {
    console.error(`DSH 检查失败：运行时 profile 生成失败: ${errorMessage(error)}`);
    return 1;
  }
  if (prepared === undefined) {
    console.error('DSH 检查失败：缺少 llm 配置，无法渲染运行时 profile');
    return 1;
  }
  try {
    const { services } = await checkDsh({
      profileDir: prepared.profile.paths.dir,
      dshHome: prepared.llm.dshHome,
    });
    console.log('DSH boot/释放: ok');
    console.log(
      `DSH profile: ${prepared.profile.paths.dir}（运行时渲染，changed=${String(prepared.profile.changed)}）`,
    );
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
