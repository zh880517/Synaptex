/**
 * 单进程服务组装：config → 单实例锁 → 运行时 DSH profile → 密钥注入 → IndexStore → Gateway（含单层联邦）
 * → AnswerService（DSH 懒启动，这里不 boot）→ Settings 服务（热应用）→ HTTP server → listen。
 *
 * 这是**唯一**的服务装配路径：服务入口 `src/server/main.ts`（`npm run serve`）调用它；
 * T7 已删除 CLI `start`，不存在第二个启动入口。T3 起"启动"与"热应用"共用 `assembleComponents()`
 * （同一条构造路径）。
 *
 * `close()` 幂等、不抛，顺序（F-1/I-7）：HTTP（停止接收新请求并等在途请求）→ settings（拒绝新事务 +
 * 等待队列中/在途事务结束）→ answer/DSH → IndexStore → memoryTools → 锁 → 撤销 env 里的密钥注入。
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';
import { createEmbeddingSettings } from '../settings/embedding.js';
import { DEFAULT_EMBEDDING, dataDir, defaultConfig, loadConfig } from '../config.js';
import { MARKDOWN_URL } from '../kb/markdown.js';
import type { FederationTool } from '../federation.js';
import { Projects } from '../integration/agents.js';
import { createHttpServer } from '../server/index.js';
import type { HttpConsoleDeps, HttpLogEntry, HttpServerOptions } from '../server/index.js';
import { buildHttpSearchGateway } from '../server/federated.js';
import { closeMemoryTools } from '../sources/index.js';
import {
  createLlmCompanion,
  createLlmSettings,
  type LlmSettings,
} from '../settings/llm.js';
import { isOpenCodeGo } from '../settings/llm-test.js';
import { createLlmKeyManager } from '../settings/llm-key.js';
import { ensureRuntimeProfile, type EnsureProfileResult } from '../settings/llm-profile.js';
import { createDpapiSecretStore, type SecretStore } from '../settings/llm-secret-store.js';
import { createSettingsService } from '../settings/service.js';
import { createOpenVikingMemory } from '../settings/openviking-memory.js';
import type { OpenVikingMemory } from '../settings/openviking-memory.js';
import { createRebuildMonitor } from '../settings/rebuild-monitor.js';
import type { RebuildMonitor } from '../settings/rebuild-monitor.js';
import type { FileOps, TimerApi } from '../settings/types.js';
import { createSlot } from '../settings/hot-apply.js';
import type { HotApplyComponents } from '../settings/hot-apply.js';
import type { SettingsService } from '../settings/service.js';
import { createSourcesSettings } from '../settings/sources.js';
import type { SourcesSettings } from '../settings/sources.js';
import { createDiagnostics } from './diagnostics.js';
import type { DiagnosticsFs } from './diagnostics.js';
import { createLogBuffer, teeLog } from './log-buffer.js';
import type { LogBuffer } from './log-buffer.js';
import type { AppConfig, GatewayRunner, LlmConfig } from '../types.js';
import { createWorkspaceRuntime, type WorkspaceRuntime, type WorkspaceRuntimeOptions } from '../workspace/runtime.js';
import { createWorkspacesSettings, type WorkspacesSettings } from '../workspace/settings.js';
import {
  assembleComponents,
  type AssembleComponentsDeps,
  type AssembleInput,
  type DisposableAnswer,
  type ServiceHandles,
} from './assemble.js';
import { formatServiceUrl, isLoopbackHost } from './endpoint.js';
import { ServiceStartError } from './errors.js';
import { logFederationBanner } from './federated.js';
import { createIndexHandle } from './index-store.js';
import type { IndexStoreHandle } from './index-store.js';
import type { IndexStore } from '../index/store.js';
import { acquireInstanceLock } from './instance-lock.js';
import { attachWindowsPipe } from '../server/windows-pipe.js';
import { UpdateManager } from './updates.js';
import type { InstanceLock } from './instance-lock.js';
import { createHistoryStore } from './history.js';
import type { HistoryStore } from './history.js';
import { WorkspaceConfigStore } from '../workspace/config-store.js';

export type { AssembleInput, DisposableAnswer };

/** 旧组件 dispose 前等待在途答案的上限（热应用与关闭共用）。 */
export const DRAIN_TIMEOUT_MS = 5_000;

export interface StartServiceOptions {
  /** 配置注入：缺省 `loadConfig(path.join(dataDir, 'config.json'))`。 */
  config?: AppConfig;
  /**
   * 控制台 `POST /api/shutdown` 被接受后的通知钩子（入口用来解除顶层 await、以退出码 0 收口）。
   * 关闭动作本身已由下方 `close()` 发起；钩子异常只记 error，不反向影响关闭。
   */
  onShutdownRequested?: () => void;
  /** 数据目录：缺省 config 模块的 `dataDir()`；同时决定 config.json / index.db / 锁 / dsh-profile 位置。 */
  dataDir?: string;
  /** 监听覆盖：缺省 `config.server.{host,port}`；port 允许 0（测试取随机端口）。 */
  host?: string;
  port?: number;
  /** HTTP 访问日志通道（原样透传 createHttpServer）；缺省 undefined=stderr，null=关闭。 */
  log?: ((entry: HttpLogEntry) => void) | null;
  /** 启动/关闭诊断（stdout）；缺省 console.log。 */
  info?: (message: string) => void;
  /** 错误诊断（stderr）；缺省 console.error。 */
  error?: (message: string) => void;
  /** 单实例锁路径；缺省 `<dataDir>/synaptex.lock`；null=关闭单实例（仅测试/宿主自管）。 */
  lockFile?: string | null;
  /** 密钥存储注入：缺省 `createDpapiSecretStore({dataDir})`；非 Windows 测试用 `createMemorySecretStore()`。 */
  secretStore?: SecretStore;
  presetStore?: (slot: string) => SecretStore;
  /** 测试注入：缺省 resolveGatewayScope + buildGateway。 */
  createGateway?: (input: AssembleInput) => GatewayRunner;
  /** 测试注入：缺省 buildAnswerService；显式返回 undefined = answer 关闭。 */
  createAnswer?: (input: AssembleInput & { gateway: GatewayRunner }) => DisposableAnswer | undefined;
  /** 测试注入：缺省 createMemoryTools(config)。 */
  createMemoryTools?: (config: AppConfig) => FederationTool[];
  /**
   * P2：OpenViking 记忆查询开关门面的注入项（路径 / DSH 根 / home / env / fs / 时钟）。
   * 缺省：`OPENVIKING_CLI_CONFIG_FILE` → `os.homedir()/.openviking/ovcli.conf`，DSH 根 `os.homedir()/.dsh`。
   * 构造期**零 IO**（路径与环境都在 `view()`/`apply()` 时求值），注入项只服务测试/宿主。
   */
  openvikingMemory?: OpenVikingMemoryInjection;
  /**
   * P3：重建进度/历史记录器的注入项（历史文件路径 / fs / 时钟 / 上限）。
   * 缺省：`<dataDir>/index-history.json` + node fs + 系统时钟 + 50 条；构造期零 IO。
   */
  rebuildMonitor?: RebuildMonitorInjection;
  /**
   * P4：日志缓冲与只读诊断门面的注入项（缓冲上限 / 只读 fs / 尾部字节上限）。
   * 缺省：500 条 256KB + node fs + 64KB；构造期零 IO。
   */
  diagnostics?: DiagnosticsInjection;
  /**
   * T6/T7：workspace 运行期装配注入项（测试用 fake detector/commandRunner/store 等）。
   * 缺省在 startService 构造一次并跨热应用复用（CodeGraph 正缓存不丢）。
   */
  workspaceRuntime?: Partial<WorkspaceRuntimeOptions>;
}

/** `StartServiceOptions.diagnostics` 的形状（`dataDir` 由服务提供，这里只给可选覆盖）。 */
export interface DiagnosticsInjection {
  fs?: DiagnosticsFs;
  logBuffer?: { maxEntries?: number; maxBytes?: number };
  fileTailBytes?: number;
}

/** `StartServiceOptions.rebuildMonitor` 的形状（`dataDir` 由服务提供，这里只给可选覆盖）。 */
export interface RebuildMonitorInjection {
  historyPath?: string;
  fs?: FileOps;
  timers?: TimerApi;
  now?: () => number;
  maxEntries?: number;
}

/** `StartServiceOptions.openvikingMemory` 的形状（门面依赖的可注入子集，不含 `log`）。 */
export interface OpenVikingMemoryInjection {
  confPath?: string;
  dshHome?: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  fs?: FileOps;
  timers?: TimerApi;
  now?: () => Date;
}

export interface ServiceHandle {
  /** 显示用地址（'::'/'0.0.0.0' 归一为 127.0.0.1）。 */
  readonly url: string;
  /** `server.address().address`。 */
  readonly host: string;
  /** `server.address().port`（port 0 时是实际端口）。 */
  readonly port: number;
  /** 已解析的绝对路径（入口打印用）。 */
  readonly dataDir: string;
  /** 原样暴露，便于既有测试/宿主。 */
  readonly server: Server;
  /** 配置服务（T5 的 `/api/settings/*` 路由直接用）。 */
  readonly settings: SettingsService<ServiceHandles>;
  /** LLM 设置门面（T5 的 `/api/settings/llm*` 直接用，见交付报告的契约表）。 */
  readonly llm: LlmSettings;
  /** OpenViking 源设置门面（T5 的 `/api/settings/sources*` + `/api/index/rebuild` 直接用）。 */
  readonly sources: SourcesSettings;
  /** 工作区 → 知识库组映射门面（`/api/settings/workspaces` 直接用）。 */
  readonly workspaces: WorkspacesSettings;
  /** 跨热应用复用的 workspace runtime（store + detector + 代码工具后端）。 */
  readonly workspaceRuntime: WorkspaceRuntime;
  /** P2 记忆查询开关门面（`/api/settings/openviking-memory*` 直接用；GET/apply/restore）。 */
  readonly openvikingMemory: OpenVikingMemory;
  /** P3 重建进度/历史（`GET /api/index/rebuild/{status,history}` 直接用；宿主也可只读轮询）。 */
  readonly rebuildMonitor: RebuildMonitor;
  /** P4 进程内日志缓冲（`GET /api/logs` 的 `source=buffer` 直接用；宿主可只读 `snapshot()`）。 */
  readonly logs: LogBuffer;
  /** `<dataDir>/index.db` 的懒打开句柄（**只读视图**用；重建经 `sources.rebuild()`）。 */
  readonly index: IndexStoreHandle;
  /** HTTP → answer/DSH → index → memoryTools → 锁；幂等（缓存同一 Promise），不抛。 */
  close(): Promise<void>;
}

interface BoundAddress {
  host: string;
  port: number;
  url: string;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toListenError(err: Error, host: string, port: number): ServiceStartError {
  const url = formatServiceUrl(host, port);
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EADDRINUSE') {
    return new ServiceStartError(
      `服务启动失败：端口已被占用（${url}）。原因：EADDRINUSE。请关闭占用该端口的进程，或用 SYNAPTEX_PORT=<端口> 指定其它端口。`,
      { code: 'EADDRINUSE', cause: err },
    );
  }
  if (code === 'EACCES') {
    return new ServiceStartError(
      `服务启动失败：无权限监听 ${url}。原因：EACCES。请换端口或检查系统防火墙/端口保留。`,
      { code: 'EACCES', cause: err },
    );
  }
  return new ServiceStartError(
    `服务启动失败：无法监听 ${url}。原因：${err.message}。请检查 host/port 配置后重试。`,
    { code: 'ELISTEN', cause: err },
  );
}

/** listen 并返回实际绑定端点；失败按 errno 映射成可见的 ServiceStartError。 */
function listen(server: Server, host: string, port: number): Promise<BoundAddress> {
  return new Promise<BoundAddress>((resolve, reject) => {
    const onError = (err: Error): void => {
      reject(toListenError(err, host, port));
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      // 成功后移除一次性监听器：避免后续 error 被已 settle 的 promise 吞掉。
      server.off('error', onError);
      const address = server.address();
      const boundHost = typeof address === 'object' && address !== null ? address.address : host;
      const boundPort = typeof address === 'object' && address !== null ? address.port : port;
      resolve({ host: boundHost, port: boundPort, url: formatServiceUrl(boundHost, boundPort) });
    });
  });
}

/** 句柄 → HTTP 快照（gateway 预包联邦，避免每请求二次包装）。 */
function toHttpOptions(
  handles: ServiceHandles,
  index: IndexStore | undefined,
  log: ((entry: HttpLogEntry) => void) | null | undefined,
  consoleDeps: HttpConsoleDeps | undefined,
): HttpServerOptions {
  const base: HttpServerOptions = {
    gateway: handles.gateway,
    config: handles.config,
    ...(index === undefined ? {} : { index }),
    ...(handles.answer === undefined ? {} : { answer: handles.answer }),
    memoryTools: handles.memoryTools,
    ...(handles.defaultProject === undefined ? {} : { defaultProject: handles.defaultProject }),
    ...(log === undefined ? {} : { log }),
    ...(consoleDeps === undefined ? {} : { console: consoleDeps }),
    ...(handles.workspaceAnswer === undefined ? {} : { workspaceAnswer: handles.workspaceAnswer }),
  };
  return { ...base, gateway: buildHttpSearchGateway(base) };
}

/** dispose 旧句柄：先等在途答案（超时不取消），再释放 DSH/记忆工具。 */
async function disposeHandles(previous: ServiceHandles, drainTimeoutMs = DRAIN_TIMEOUT_MS): Promise<void> {
  try {
    await (previous.answer ?? previous.workspaceOnly)?.waitIdle?.(drainTimeoutMs);
  } catch {
    // waitIdle 约定不抛；兜底保持 dispose 链不断。
  }
  await (previous.answer ?? previous.workspaceOnly)?.dispose?.();
  await closeMemoryTools(previous.memoryTools);
}

export async function startService(options: StartServiceOptions = {}): Promise<ServiceHandle> {
  /** 控制台 overview.uptimeMs 的起点（进程 uptime 在测试进程里会包含更早的启动）。 */
  const startedAt = Date.now();
  // P4：日志环形缓冲（纯内存、构造期零 IO）必须在 info/error 之前建好；tee 是**唯一**的接线点，
  // 因此服务自身与全部下游组件的诊断行都进缓冲（旁路直写的不进，见 docs/development/architecture.md）。
  const logBuffer = createLogBuffer(options.diagnostics?.logBuffer);
  const info = teeLog(logBuffer, 'info', options.info ?? ((message: string) => console.log(message)));
  const error = teeLog(logBuffer, 'error', options.error ?? ((message: string) => console.error(message)));
  const dir = path.resolve(options.dataDir ?? dataDir());
  // 只读诊断门面（日志文件尾部）：构造期零 IO，只做 path 拼接与越界守卫。
  const diagnostics = createDiagnostics({
    dataDir: dir,
    buffer: logBuffer,
    ...(options.diagnostics?.fs === undefined ? {} : { fs: options.diagnostics.fs }),
    ...(options.diagnostics?.fileTailBytes === undefined
      ? {}
      : { fileTailBytes: options.diagnostics.fileTailBytes }),
  });

  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new ServiceStartError(
      `服务启动失败：无法创建数据目录（${dir}）。原因：${messageOf(err)}。请检查该目录的写权限或用 SYNAPTEX_HOME 指定可写目录。`,
      { code: 'ECONFIG', cause: err },
    );
  }

  // 工作区登记、映射和外部目录授权统一收敛到 workspace-config.json；旧文件只用于一次性迁移和人工恢复。
  // 注入自定义文件系统的测试仍走旧映射文件，以便验证不可读文件的错误契约。
  const workspaceConfig = options.workspaceRuntime?.fs ? undefined : new WorkspaceConfigStore(path.join(dir, 'workspace-config.json'), {
    legacyProjectsFile: path.join(dir, 'projects.json'),
    legacyMappingsFile: path.join(dir, 'workspaces.json'),
    legacyGrantsDir: path.join(dir, 'workspace-grants'),
  });
  if (workspaceConfig) {
    try {
      workspaceConfig.migrate();
    } catch (err) {
      throw new ServiceStartError(
        `服务启动失败：工作区配置无法加载（${workspaceConfig.file}）。原因：${messageOf(err)}。`,
        { code: 'ECONFIG', cause: err },
      );
    }
  }

  const configPath = path.join(dir, 'config.json');
  let config: AppConfig;
  if (options.config !== undefined) {
    config = options.config;
  } else {
    try {
      config = loadConfig(configPath);
    } catch (err) {
      throw new ServiceStartError(
        `服务启动失败：配置无法加载（${configPath}）。原因：${messageOf(err)}。请检查 config.json，或删除 config.json 后由内置默认配置重建（管理页保存会重新写入）。`,
        { code: 'ECONFIG', cause: err },
      );
    }
  }

  const requestedHost = options.host ?? config.server.host;
  const host = requestedHost === '[::1]' ? '::1' : requestedHost;
  const port = options.port ?? config.server.port;
  // S1：只 bind 回环，非回环 host 直接可见报错（不 warn 后继续监听公网）。
  if (!isLoopbackHost(host)) {
    throw new ServiceStartError(
      `服务启动失败：只允许监听回环地址（127.0.0.1 / ::1 / localhost），实际 host=${host}。原因：本服务只面向本机。请修改 config.json 的 server.host 或使用默认值后重试。`,
      { code: 'EHOST' },
    );
  }

  // 运行时 DSH profile：必须在任何组件构造之前生成（provider 配置的唯一事实源）。
  const lock: InstanceLock = await acquireInstanceLock({
    dir, host, port,
    ...(options.lockFile === undefined ? {} : { lockFile: options.lockFile }),
    info, error,
  });
  let profile: EnsureProfileResult;
  try {
    const llm = config.llm ?? defaultConfig().llm;
    if (llm === undefined) throw new Error('缺少内置 LLM 默认配置');
    profile = await ensureRuntimeProfile({ dataDir: dir, llm });
  } catch (err) {
    await lock.release();
    throw new ServiceStartError(
      `服务启动失败：无法生成运行时 DSH profile（${dir}）。原因：${messageOf(err)}。`
        + '请检查数据目录写权限，或重新安装（profiles/synaptex 种子缺失属于安装不完整）。',
      { code: 'ESTART', cause: err },
    );
  }


  let server: Server | undefined;
  let index: IndexStoreHandle | undefined;
  let documents: WorkspaceRuntime['knowledge'] | undefined;
  let slot: HotApplyComponents<ServiceHandles> | undefined;
  let settings: SettingsService<ServiceHandles> | undefined;
  let embeddingSettings: ReturnType<typeof createEmbeddingSettings> | undefined;
  let llmSettings: LlmSettings | undefined;
  let sourcesSettings: SourcesSettings | undefined;
  let openvikingMemory: OpenVikingMemory | undefined;
  let rebuildMonitor: RebuildMonitor | undefined;
  /** close() 时撤销 env 里的密钥注入。 */
  let clearInjectedKey: (() => void) | undefined;

  let closing: Promise<void> | undefined;
  let detachPipe: (() => void) | undefined;
  let updates: UpdateManager | undefined;
  let history: HistoryStore | undefined;
  // close() 契约是「不抛」：注入的 error logger 本身抛错不得中断释放链（尤其锁）。
  const safeError = (message: string): void => {
    try {
      error(message);
    } catch {
      // 日志通道异常不得影响资源释放。
    }
  };
  const doClose = async (): Promise<void> => {
    updates?.close();
    detachPipe?.();
    // 0) HTTP：停止接收新请求 + 关空闲 keep-alive，等在途请求结束
    //    （在途热应用在请求处理器里被 await，因此这里结束时不会再刷新句柄）。
    const current = server;
    if (current !== undefined && current.listening) {
      try {
        current.closeIdleConnections?.();
        await new Promise<void>((resolve) => {
          current.close(() => resolve());
        });
      } catch (err) {
        safeError(`关闭 HTTP 服务失败: ${messageOf(err)}`);
      }
    }
    // 1) settings（F-1/I-7）：置关闭标记拒绝新事务 → 等待队列中/在途事务结束（超时由服务记录）。
    //    这保证下面读到的 `slot.current()` 就是最终生效的那件，不会在 dispose 之后又被 swap 替换。
    try {
      await settings?.dispose();
    } catch (err) {
      safeError(`关闭配置服务失败: ${messageOf(err)}`);
    }
    // 2) answer / DSH（槽里"当前那件"）：漏这步会残留 fiber/定时器，进程不退出。
    embeddingSettings?.close();
    const handles = slot?.current();
    try {
      await (handles?.answer ?? handles?.workspaceOnly)?.dispose?.();
    } catch (err) {
      safeError(`关闭 answer 失败: ${messageOf(err)}`);
    }
    // 3) index.db
    try {
      documents?.close();
    } catch (err) {
      safeError(`关闭工作区文档索引失败: ${messageOf(err)}`);
    }
    try {
      index?.close();
    } catch (err) {
      safeError(`关闭索引失败: ${messageOf(err)}`);
    }
    // 4) memoryTools（server 'close' 钩子可能已关；closeMemoryTools 幂等且不抛）。
    try {
      await closeMemoryTools(handles?.memoryTools ?? []);
    } catch (err) {
      safeError(`关闭记忆工具失败: ${messageOf(err)}`);
    }
    // 5) 锁（最后；只删自己 pid 的锁）。释放失败也不得让 close() 抛出。
    try {
      await lock.release();
    } catch (err) {
      safeError(`释放单实例锁失败: ${messageOf(err)}`);
    }
    // 6) 撤销 env 里的密钥注入（进程退出前不把 DPAPI 明文留在环境快照里）。
    try {
      clearInjectedKey?.();
    } catch (err) {
      safeError(`撤销密钥注入失败: ${messageOf(err)}`);
    }
    try {
      history?.close?.();
    } catch (err) {
      safeError(`关闭历史库失败: ${messageOf(err)}`);
    }
  };
  const close = (): Promise<void> => (closing ??= doClose());

  try {
    // 懒打开句柄：启动时**不建库**（无库仍打印「索引: 未构建」）；重建时才 ensure()。
    index = createIndexHandle(dir, () => (settings?.config() ?? config).embedding ?? DEFAULT_EMBEDDING);

    // R-48：`index.db` 存在但不可读（非 SQLite 文件 / 损坏页）时 `index.current()` 会同步抛
    // （`new IndexStore()` → `ERR_SQLITE_ERROR: file is not a database`）。这里统一兜底成「无索引」：
    // 启动不再 ESTART、运行期不再把异常抛进请求回调（进程崩溃），只降级 + **一条**可见日志。
    // `ensure()` 不放行：`POST /api/index/rebuild` 仍映射 EINDEX → 500（语义不变）。
    // 一次性标记只在**一次完整读取成功之后**复位（见 `readIndexStore` / `readIndexCounts`）：
    // 句柄读成功但 `counts()` 失败（header 合法、数据页损坏）时不得复位，否则每次统计都会重打日志。
    let indexReadFailed = false;
    const reportIndexFailure = (err: unknown): void => {
      if (indexReadFailed) return;
      indexReadFailed = true;
      error(
        `[service] 索引库不可读（${index?.file ?? path.join(dir, 'index.db')}）：${messageOf(err)}。`
          + '已降级为「无索引」：检索走 OpenViking 实时查询、answer 关闭；'
          + '删除或改名该 index.db 后再在管理页「重建索引」（损坏文件无法就地重建，ensure() 仍返回 EINDEX）。',
      );
    };
    /** 只读句柄，**不碰**一次性标记：让调用方在「完整读取成功」后再复位（F5）。 */
    const peekIndexStore = (): IndexStore | undefined => {
      try {
        return index?.current();
      } catch (err) {
        reportIndexFailure(err);
        return undefined;
      }
    };
    /** 读句柄即完整读取（调用方只用 store，不再二次查询）→ 成功即复位标记。 */
    const readIndexStore = (): IndexStore | undefined => {
      const store = peekIndexStore();
      if (store !== undefined) indexReadFailed = false;
      return store;
    };
    /** 启动统计用：`counts()` 自身也可能抛（读页失败），与打不开库同样降级。 */
    const readIndexCounts = (): { documents: number; sections: number } | undefined => {
      const store = peekIndexStore();
      if (store === undefined) return undefined;
      try {
        const counts = store.counts();
        // 只有「句柄 + 计数」都成功才算完整读取成功，此时才复位（否则 counts 类损坏每次重打）。
        indexReadFailed = false;
        return counts;
      } catch (err) {
        reportIndexFailure(err);
        return undefined;
      }
    };

    // 密钥：DPAPI 优先注入 env（`buildAnswerService` 仍按 apiKeyEnv 读 env，唯一读取点不变）。
    const secret = options.secretStore ?? createDpapiSecretStore({ dataDir: dir, log: info });
    // 保留原服务的 llm.bin。预设各用独立 DPAPI 文件，Strata 的端口变化也不能沿用密钥。
    const stores = new Map<string, SecretStore>();
    const secretFor = (llm: LlmConfig) => {
      const base = llm.baseUrl.replace(/\/+$/, '');
      const slot = isOpenCodeGo(base) ? 'opencode-go'
        : llm.apiKeyEnv === 'STRATA_API_KEY' ? 'strata-' + createHash('sha256').update(base).digest('hex').slice(0, 24)
        : undefined;
      if (!slot) return secret;
      if (!stores.has(slot)) stores.set(slot, options.presetStore?.(slot) ?? createDpapiSecretStore({
        dataDir: dir, file: path.join(dir, 'secrets', slot + '.bin'), log: info,
      }));
      return stores.get(slot)!;
    };
    const keys = createLlmKeyManager({ secret, secretFor, log: info });
    clearInjectedKey = () => keys.clear();
    const keySource = await keys.sync(config.llm);

    const companion = createLlmCompanion({ secret, keys, dataDir: dir, log: info, error });
    // workspace 运行期：构造一次、跨热应用复用；门面复用同一 store（构造期零 IO）。
    const workspaceRuntime = createWorkspaceRuntime({
      ...(options.workspaceRuntime ?? {}),
      dataDir: dir,
      ...(workspaceConfig === undefined ? {} : { workspaceConfig }),
      log: options.workspaceRuntime?.log ?? info,
    });
    documents = workspaceRuntime.knowledge;
    const workspaceSettings = createWorkspacesSettings({
      settings: { config: () => settings?.config() ?? config },
      store: workspaceRuntime.store,
      log: info,
    });
    const deps: AssembleComponentsDeps = {
      dataDir: dir,
      // getter：每次装配按「当前已打开的库」求值（重建新建库后下一次热应用即可看到章节）。
      // 损坏库经 `readIndexStore()` 降级为 undefined（= 无索引，answer 关闭、不补读正文）。
      get sections() {
        return readIndexStore();
      },
      error,
      profileDir: profile.paths.dir,
      info,
      ...(options.createGateway === undefined ? {} : { createGateway: options.createGateway }),
      ...(options.createAnswer === undefined ? {} : { createAnswer: options.createAnswer }),
      ...(options.createMemoryTools === undefined ? {} : { createMemoryTools: options.createMemoryTools }),
      workspace: workspaceRuntime,
    };
    /**
     * 启动与热应用共用同一条构造路径（E9：不存在第二套装配）。
     * 保留 `assembleComponents(config, deps)` / `build: (next) => assembleComponents(next, deps)`
     * 两处字面调用形状（`tests/server-startup.test.ts` 的静态接线锁）。
     */
    const initial = assembleComponents(config, deps);
    slot = createSlot<ServiceHandles>(initial);
    const components = slot;
    settings = createSettingsService<ServiceHandles>({
      configPath,
      dataDir: dir,
      initialConfig: config,
      onPublished: next => embeddingSettings?.publish(next),
      components,
      build: (next) => assembleComponents(next, deps),
      dispose: (previous) => disposeHandles(previous),
      log: info,
      error,
    });
    embeddingSettings = createEmbeddingSettings(settings, workspaceRuntime.knowledge, readIndexStore, safeError);
    embeddingSettings.publish(config);
    llmSettings = createLlmSettings({
      settings,
      secret,
      secretFor,
      keys,
      companion,
      log: info,
    });
    // P3（重建进度/历史）：构造期零 IO（只做 dataDir/historyPath 的路径守卫），
    // 必须建在 sourcesSettings 之前——它是重建门面的依赖。
    rebuildMonitor = createRebuildMonitor({
      dataDir: dir,
      ...(options.rebuildMonitor ?? {}),
      log: info,
      error,
    });
    sourcesSettings = createSourcesSettings({
      settings,
      index,
      sectionsActive: () => components.current().sectionsBound,
      retryVectors: () => embeddingSettings?.retryVectors(),
      refreshRuntime: async () => {
        await settings!.apply({ sections: {} }, { reason: 'index-ready', refreshRuntime: true });
      },
      rebuildMonitor,
      log: info,
      error,
    });

    // P2（记忆查询开关）：构造期零 IO——路径/env/DSH 探测都在 `view()`/`apply()` 时求值，
    // 因此既有的 `startService` 测试不会因为这个门面被带到真实 home 去读文件。
    openvikingMemory = createOpenVikingMemory({
      ...(options.openvikingMemory ?? {}),
      log: info,
    });

    // 控制台依赖（T5）：只构造一次；门面内部读 `settings.config()`，热应用后天然看到新配置。
    // `close` 定义在下方（:316），此处闭包引用安全（调用发生在服务启动完成之后）。
    if (process.platform === 'win32' && process.env.SYNAPTEX_WINDOWS_EXE && process.env.SYNAPTEX_RELEASE) {
      updates = new UpdateManager({ dir: path.join(dir,'releases'), active:process.env.SYNAPTEX_RELEASE,
        modulus:process.env.SYNAPTEX_MODULUS!, feed:process.env.SYNAPTEX_FEED ?? '',
        isIndexing: () => rebuildMonitor?.status().state === 'running',
        send: command => process.stdout.write(command) });
    }
    history ??= createHistoryStore(dir);
    try {
      const legacy = readIndexStore()?.recentRetrievalLogs(Date.now() - 30 * 24 * 60 * 60 * 1000) ?? [];
      history.migrateRetrievalLogs?.(legacy);
    } catch (err) {
      safeError(`迁移检索历史失败: ${messageOf(err)}`);
    }
    const consoleDeps: HttpConsoleDeps = {
      updates,
      settings,
      llm: llmSettings,
      embedding: embeddingSettings,
      sources: sourcesSettings,
      workspaces: workspaceSettings,
      documents: workspaceRuntime.knowledge,
      openvikingMemory,
      rebuildMonitor,
      logs: diagnostics,
      dataDir: dir,
      startedAt,
      shutdown: () => {
        const closed = close();
        try {
          options.onShutdownRequested?.();
        } catch (err) {
          safeError(`关闭请求通知失败: ${messageOf(err)}`);
        }
        return closed;
      },
      projects: workspaceConfig === undefined ? new Projects(dir) : new Projects(dir, undefined, undefined, workspaceConfig),
      history,
      log: info,
    };

    // 快照按「当前句柄 + 当前 index store」做身份缓存：稳态下每个请求零分配。
    // store 身份参与缓存键，是因为重建可能**新建** index.db —— 不加就会让 /api/index/status
    // 继续显示「未构建」，而检索日志/统计写进旧库句柄（Q6/§4.7）。
    let snapshotHandles: ServiceHandles | undefined;
    let snapshotStore: IndexStore | undefined;
    let snapshotOptions: HttpServerOptions | undefined;
    const snapshot = (): HttpServerOptions => {
      const handles = components.current();
      // 快照也是每请求一次：损坏库的降级点必须在这里，否则异常会先于路由抛进请求回调。
      const store = readIndexStore();
      if (snapshotOptions === undefined || snapshotHandles !== handles || snapshotStore !== store) {
        snapshotHandles = handles;
        snapshotStore = store;
        snapshotOptions = toHttpOptions(handles, store, options.log, consoleDeps);
      }
      return snapshotOptions;
    };
    server = createHttpServer({ ...snapshot(), runtime: { current: snapshot } });

    const bound = await listen(server, host, port);
    await lock.update({ host: bound.host, port: bound.port, url: bound.url });
    if (process.platform === 'win32' && process.env.SYNAPTEX_WINDOWS_EXE) {
      detachPipe = attachWindowsPipe(snapshot, process.stdin, process.stdout);
      updates?.start();
    }

    const counts = readIndexCounts();
    info(`Synaptex 已启动: ${bound.url}`);
    const localCount = (config.sources?.length ? config.sources : [config.openviking])
      .filter(s => s.baseUrl === MARKDOWN_URL).length;
    info(localCount
      ? `知识源: ${localCount} 个本地 Markdown 目录，共 ${config.sources?.length || 1} 个源`
      : `OpenViking: ${config.openviking.baseUrl} (kbUri=${config.openviking.kbUri}, project=${config.openviking.project})`);
    info(
      counts === undefined
        ? localCount ? '索引: 未构建（本地 Markdown 需要先重建索引）' : '索引: 未构建（实时查 OpenViking）'
        : `索引: ${counts.documents} docs / ${counts.sections} sections`,
    );
    const { answer, sectionsBound } = initial;
    const directKb = config.answer?.useDsh === false;
    const missing = directKb ? '请开启 DSH 或检查章节索引' : keySource === 'none' ? '需要 LLM key' : !sectionsBound ? '需要先建立章节索引' : '请查看诊断日志';
    info(`LLM answer: ${answer ? (directKb ? 'on (KB direct)' : `on (DSH/${config.llm?.model ?? 'unknown'})`) : `off（/api/answer ${missing}）`}`);
    info(`LLM key: source=${keySource}`);
    info(`DSH profile: ${profile.paths.dir}`);
    logFederationBanner(config, components.current().memoryTools, info);

    const handle: ServiceHandle = {
      url: bound.url,
      host: bound.host,
      port: bound.port,
      dataDir: dir,
      server,
      settings,
      llm: llmSettings,
      sources: sourcesSettings,
      workspaces: workspaceSettings,
      workspaceRuntime,
      openvikingMemory,
      rebuildMonitor,
      logs: logBuffer,
      index,
      close,
    };
    return handle;
  } catch (cause) {
    // 回滚顺序与关闭相反（HTTP → answer → index → memoryTools → 锁）；doClose 已逐段容错。
    await doClose();
    if (cause instanceof ServiceStartError) throw cause;
    throw new ServiceStartError(
      `服务启动失败：无法组装本地服务（dataDir=${dir}）。原因：${messageOf(cause)}。请检查配置与数据目录后重试。`,
      { code: 'ESTART', cause },
    );
  }
}
