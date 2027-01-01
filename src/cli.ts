#!/usr/bin/env node
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_EMBEDDING, dataDir, defaultConfig, ensureDataDir, loadConfig, resolveSources } from './config.js';
import { runMcpStdio } from './mcp.js';
import { checkDsh } from './dsh/boot.js';
import { prepareDshRuntime } from './settings/llm-profile.js';
import type { PreparedDshRuntime } from './settings/llm-profile.js';
import { createLlmKeyManager, type LlmKeyManager } from './settings/llm-key.js';
import { createDpapiSecretStore } from './settings/llm-secret-store.js';
import {
  buildAnswerService,
  buildFederatedSearchGateway,
  buildGateway,
  indexPath,
  logFederationBanner,
  openIndex,
  resolveGatewayScope,
} from './service/index.js';
import { isMultiSourceRun, rebuildIndexForSources } from './index/build.js';
import { IndexStore } from './index/store.js';
import { closeMemoryTools, createMemoryTools } from './sources/index.js';
import { WorkspaceAnswerService } from './answer/workspace.js';
import { createWorkspaceRuntime } from './workspace/runtime.js';
import { Projects, projectForDirectory } from './integration/agents.js';
import { WorkspaceConfigStore } from './workspace/config-store.js';
import { commandPath, disableAutostart, enableAutostart, statusAutostart } from './autostart.js';
import type {
  AnswerMode,
  AppConfig,
  SearchContext,
  SourceScope,
  WorkspaceAnswerRunner,
} from './types.js';

const USAGE = `用法: synaptex <命令> [参数...]

命令:
  serve              启动当前用户 Node 服务
  mcp                以 stdio MCP server 运行
  autostart <enable|disable|status>
                     管理当前用户登录后启动任务
  index              从已配置的知识源增量构建/刷新本地章节索引
  search <query...>  检索知识库并以 JSON 输出（--project <p>，--scopes project,global，--federation|--no-federation）
  answer <query...>  生成最小关键点答案（--mode fast|deep|auto，--top-k N，--project <p>，--scopes project,global）
  dsh-check          启动/释放内嵌 DSH 最小核心并列出关键服务

数据目录按 SYNAPTEX_HOME、Windows %APPDATA%\\Synaptex、其他系统 ~/.synaptex 的顺序解析。`;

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
  const multi = isMultiSourceRun(sources);
  console.log(`索引文件: ${indexPath(dataDir())}`);
  if (!multi) {
    // 旧单 KB 配置：输出与 M1.1 保持一致。
    console.log(`KB: ${enabled[0]?.kbUri}`);
  } else {
    console.log(
      `sources: ${enabled.map((source) => `${source.id}(${source.kbUri}, project=${source.project}, scope=${source.scope})`).join(' | ')}`,
    );
  }
  try {
    store.embedded.configure(config.embedding ?? DEFAULT_EMBEDDING);
    // 逐 source 构建 + 聚合 + 条件 prune 的唯一实现（与 POST /api/index/rebuild 共用）。
    // 本函数只保留前置检查、旧文案与退出码，格式字符串不得改动（输出逐字不变的 golden 锁定）。
    const result = await rebuildIndexForSources({
      sources,
      store,
      concurrency: 4,
      onSourceStart: (source) => {
        if (multi) {
          console.log(`${`[${source.id}] `}开始: ${source.baseUrl} kbUri=${source.kbUri} project=${source.project} scope=${source.scope}`);
        }
      },
      onProgress: ({ sourceId, done, total, uri, skipped, failed }) => {
        if (done % 20 === 0 || done === total) {
          const prefix = multi ? `[${sourceId}] ` : '';
          const status = failed ? 'FAILED' : skipped ? 'skip' : 'indexed';
          console.log(`${prefix}[${done}/${total}] ${status} ${uri}`);
        }
      },
      onSourceDone: (outcome) => {
        const prefix = multi ? `[${outcome.id}] ` : '';
        // 单 source 的聚合行在循环后统一打印（与 M1.1 逐字一致），多 source 逐 source 打印。
        if (multi) {
          console.log(
            `${prefix}索引完成: total=${outcome.total} indexed=${outcome.indexed} skipped=${outcome.skipped} removed=${outcome.removed} failed=${outcome.failed.length} documents=${outcome.documents} sections=${outcome.sections}`,
          );
        }
        for (const failure of outcome.failed.slice(0, 10)) {
          console.log(`${prefix}失败: ${failure.uri}: ${failure.error}`);
        }
      },
      onSourceFailed: (source, error) => {
        console.error(`[${source.id}] 失败: ${errorMessage(error)}`);
      },
    });
    if (!multi) {
      // 旧单 KB 输出：聚合行与原 `索引完成` 逐字一致（documents/sections 沿用全库计数）。
      console.log(
        `索引完成: total=${result.totals.total} indexed=${result.totals.indexed} skipped=${result.totals.skipped} removed=${result.totals.removed} failed=${result.totals.failed} documents=${store.counts().documents} sections=${store.counts().sections}`,
      );
    }
    if (!result.ok) {
      // prune 失败与 source 构建失败是两回事：只在 prune 失败时改口径（审查 T4-F2）。
      if (result.pruneError !== undefined) {
        for (const line of result.errors) console.error(line);
        console.error('清理未配置 source 失败，索引重建未完成');
      } else {
        console.error('有 source 索引失败，跳过清理未配置 source');
      }
      return 1;
    }
    if (multi || result.prunedDocuments > 0) {
      console.log(`清理未配置 source: 删除 ${result.prunedDocuments} 文档`);
    }
    return 0;
  } finally {
    store.close();
  }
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

/** CLI `answer`/`mcp` 复用服务的 DPAPI 密钥，不要求宿主预先导出 apiKeyEnv。 */
async function prepareCliLlmKey(config: AppConfig): Promise<LlmKeyManager | undefined> {
  if (config.llm === undefined) return undefined;
  const secret = createDpapiSecretStore({ dataDir: dataDir() });
  const keys = createLlmKeyManager({ secret, log: line => console.error(line) });
  await keys.sync(config.llm);
  return keys;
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
      '用法: node dist/src/cli.js search <query...> [--project <p>] [--scopes project,global] [--federation|--no-federation]',
    );
    return 2;
  }
  const context = toSearchContext(project, scopes, federation);
  const config = loadConfig();
  const scope = resolveGatewayScope(config);
  const store = openIndex(dataDir());
  store?.embedded.configure(config.embedding ?? DEFAULT_EMBEDDING);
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
      '用法: node dist/src/cli.js answer <query...> [--mode fast|deep|auto] [--top-k N] [--project <p>] [--scopes project,global]',
    );
    return 2;
  }
  const context = toSearchContext(project, scopes);
  const config = loadConfig();
  const keyManager = await prepareCliLlmKey(config);
  const scope = resolveGatewayScope(config);
  const store = openIndex(dataDir());
  store?.embedded.configure(config.embedding ?? DEFAULT_EMBEDDING);
  if (!store) {
    keyManager?.clear();
    console.error('没有章节索引，请先重建索引（/settings 或 POST /api/index/rebuild）');
    return 1;
  }
  const gateway = buildGateway(config, scope, store);
  // I-6：用当前设置渲染的运行时 profile（含 Config() 校验），不再回落到包内 profile。
  let prepared: PreparedDshRuntime | undefined;
  try {
    prepared = await prepareCliDshRuntime(config);
  } catch (error) {
    store.close();
    keyManager?.clear();
    console.error(`运行时 DSH profile 生成失败: ${errorMessage(error)}`);
    return 1;
  }
  const answer = prepared === undefined
    ? undefined
    : buildAnswerService(config, store, gateway, undefined, prepared.llm.dshHome, prepared.llm);
  if (!answer) {
    store.close();
    keyManager?.clear();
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
    keyManager?.clear();
  }
}

async function commandMcp(): Promise<number> {
  const config = loadConfig();
  const keyManager = await prepareCliLlmKey(config);
  const scope = resolveGatewayScope(config);
  const store = openIndex(dataDir());
  store?.embedded.configure(config.embedding ?? DEFAULT_EMBEDDING);
  if (!store) {
    keyManager?.clear();
    console.error('没有章节索引，请先重建索引（/settings 或 POST /api/index/rebuild）');
    return 1;
  }
  const bareGateway = buildGateway(config, scope, store);
  // 记忆工具：仅 search 用联邦 wrapper；answer 仍用裸 gateway（Q11：答案/citation 以 KB 为准）。
  const memoryTools = createMemoryTools(config);
  const gateway = buildFederatedSearchGateway(config, bareGateway, memoryTools, scope.defaultProject);
  // workspace 运行期（store + detector + 代码工具后端）：stdio MCP 与 HTTP /mcp 共用同一契约。
  const workspaceRuntime = createWorkspaceRuntime({
    dataDir: dataDir(),
    log: (line) => console.error(line),
  });
  workspaceRuntime.knowledge.configureEmbedding(config.embedding ?? DEFAULT_EMBEDDING);
  // I-6：CLI `mcp` 的 answer 也走运行时 profile；profile 生成失败只关 answer（检索仍可用，错误可见）。
  let prepared: PreparedDshRuntime | undefined;
  try {
    prepared = await prepareCliDshRuntime(config);
  } catch (error) {
    console.error(`[synaptex] 运行时 DSH profile 生成失败，answer 关闭: ${errorMessage(error)}`);
  }
  const answer = prepared === undefined
    ? undefined
    : buildAnswerService(config, store, bareGateway, undefined, prepared.llm.dshHome, prepared.llm, workspaceRuntime);
  const workspaceAnswer: WorkspaceAnswerRunner = answer !== undefined
    ? answer as unknown as WorkspaceAnswerRunner
    : new WorkspaceAnswerService({
      gateway: bareGateway,
      sections: store,
      workspaces: workspaceRuntime.store,
      documents: root => workspaceRuntime.knowledge.resolve(root, config.gateway),
      sources: () => resolveSources(config),
      codeGraph: workspaceRuntime.detector,
      codeGraphBackend: workspaceRuntime.codeGraph,
      grepBackend: workspaceRuntime.grep,
      maxAnswerChars: config.answer?.maxAnswerChars,
      topKDefault: config.answer?.candidateTopK ?? 15,
      log: (line) => console.error(line),
    });
  const workspaceConfigPath = path.join(dataDir(), 'workspace-config.json');
  const workspaceConfig = existsSync(workspaceConfigPath)
    ? new WorkspaceConfigStore(workspaceConfigPath, {
        legacyProjectsFile: path.join(dataDir(), 'projects.json'),
        legacyMappingsFile: path.join(dataDir(), 'workspaces.json'),
        legacyGrantsDir: path.join(dataDir(), 'workspace-grants'),
      })
    : undefined;
  const boundWorkspace = projectForDirectory(
    new Projects(dataDir(), undefined, undefined, workspaceConfig).list(),
    process.cwd(),
  )?.path;
  let server: Awaited<ReturnType<typeof runMcpStdio>> | undefined;
  try {
    server = await runMcpStdio({
      boundWorkspace,
      gateway,
      sections: store,
      answer,
      workspaceAnswer,
    });
    logFederationBanner(config, memoryTools, (message) => console.error(message));
    console.error('[synaptex] MCP stdio 已启动（synaptex_answer）');
    return await new Promise<number>((resolve) => {
      let closing = false;
      const shutdown = (): void => {
        if (closing) return;
        closing = true;
        void (async () => {
          try { await server?.close(); } catch { /* ignore */ }
          try { workspaceRuntime.knowledge.close(); } catch { /* ignore */ }
          try { store.close(); } catch { /* ignore */ }
          await closeMemoryTools(memoryTools);
          try { await answer?.dispose(); } catch { /* ignore */ }
          keyManager?.clear();
          resolve(0);
        })();
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
  } catch (error) {
    console.error(`MCP 启动失败: ${errorMessage(error)}`);
    workspaceRuntime.knowledge.close();
    store.close();
    await closeMemoryTools(memoryTools);
    if (answer) await answer.dispose();
    keyManager?.clear();
    return 1;
  }
}

async function commandServe(): Promise<number> {
  const { runServe } = await import('./server/main.js');
  return runServe();
}

function commandAutostart(action: string | undefined): number {
  try {
    const result = action === 'enable'
      ? enableAutostart()
      : action === 'disable'
        ? disableAutostart()
        : action === 'status'
          ? statusAutostart()
          : undefined;
    if (result === undefined) {
      console.error('用法: synaptex autostart <enable|disable|status>');
      return 2;
    }
    console.log(JSON.stringify({
      task: result.taskName,
      exists: result.exists,
      command: result.command,
      status: result.status,
      lastRunResult: result.lastRunResult,
    }, null, 2));
    if (action === 'enable') console.error(`已启用当前用户登录任务，命令: ${commandPath()}`);
    if (action === 'disable') console.error('已禁用当前用户登录任务');
    return 0;
  } catch (error) {
    console.error(`自启动操作失败: ${errorMessage(error)}`);
    return 1;
  }
}

async function commandDshCheck(): Promise<number> {
  const config = loadConfig();
  const keyManager = await prepareCliLlmKey(config);
  // I-6：显式用运行时渲染的 profile（与 startService 同一事实源），不再用包内 profile。
  let prepared: PreparedDshRuntime | undefined;
  try {
    prepared = await prepareCliDshRuntime(config);
  } catch (error) {
    console.error(`DSH 检查失败：运行时 profile 生成失败: ${errorMessage(error)}`);
    keyManager?.clear();
    return 1;
  }
  if (prepared === undefined) {
    console.error('DSH 检查失败：缺少 llm 配置，无法渲染运行时 profile');
    keyManager?.clear();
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
    keyManager?.clear();
    return Object.values(services).every(Boolean) ? 0 : 1;
  } catch (err) {
    console.error(`DSH 检查失败: ${errorMessage(err)}`);
    keyManager?.clear();
    return 1;
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'serve':
      return await commandServe();
    case 'autostart':
      return commandAutostart(rest[0]);
    case 'index':
      return await commandIndex();
    case 'mcp':
      return await commandMcp();
    case 'search':
      return await commandSearch(rest);
    case 'answer':
      return await commandAnswer(rest);
    case 'dsh-check':
      return await commandDshCheck();
    case '--help':
      console.log(USAGE);
      return 0;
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
