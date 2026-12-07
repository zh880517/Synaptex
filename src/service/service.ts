/**
 * 单进程服务组装：config → 单实例锁 → IndexStore → Gateway（含单层联邦）→ AnswerService
 *（DSH 懒启动，这里不 boot）→ HTTP server → listen。
 *
 * 这是 T1 之后**唯一**的服务装配路径：CLI `start` 与 `src/server/main.ts` 都调用它，
 * 不存在第二套 bootstrap。`close()` 幂等、不抛，按 HTTP → AnswerService/DSH → IndexStore →
 * memoryTools → 锁 的顺序释放。
 */
import { mkdirSync } from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';
import { dataDir, loadConfig } from '../config.js';
import type { FederationTool } from '../federation.js';
import { createHttpServer } from '../server/index.js';
import type { HttpLogEntry } from '../server/index.js';
import { closeMemoryTools, createMemoryTools } from '../sources/index.js';
import type { AnswerRunner, AppConfig, GatewayRunner, SectionStore } from '../types.js';
import { buildAnswerService, buildGateway, resolveGatewayScope } from './assemble.js';
import type { GatewayScope } from './assemble.js';
import { formatServiceUrl, isLoopbackHost } from './endpoint.js';
import { ServiceStartError } from './errors.js';
import { logFederationBanner } from './federated.js';
import { openIndex } from './index-store.js';
import type { IndexStore } from '../index/store.js';
import { acquireInstanceLock } from './instance-lock.js';
import type { InstanceLock } from './instance-lock.js';

/** 组装用输入：配置 + 已解析 dataDir + 已打开的索引 + 派生 scope。 */
export interface AssembleInput {
  config: AppConfig;
  dataDir: string;
  sections: SectionStore | undefined;
  scope: GatewayScope;
}

/** AnswerService 形状 + 可选 dispose（DSH runtime 释放）。 */
export type DisposableAnswer = AnswerRunner & { dispose?(): Promise<void> | void };

export interface StartServiceOptions {
  /** 配置注入：缺省 `loadConfig(path.join(dataDir, 'config.json'))`。 */
  config?: AppConfig;
  /** 数据目录：缺省 config 模块的 `dataDir()`；同时决定 config.json / index.db / 锁位置。 */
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
  /** 测试注入：缺省 resolveGatewayScope + buildGateway。 */
  createGateway?: (input: AssembleInput) => GatewayRunner;
  /** 测试注入：缺省 buildAnswerService；显式返回 undefined = answer 关闭。 */
  createAnswer?: (input: AssembleInput & { gateway: GatewayRunner }) => DisposableAnswer | undefined;
  /** 测试注入：缺省 createMemoryTools(config)。 */
  createMemoryTools?: (config: AppConfig) => FederationTool[];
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

export async function startService(options: StartServiceOptions = {}): Promise<ServiceHandle> {
  const info = options.info ?? ((message: string) => console.log(message));
  const error = options.error ?? ((message: string) => console.error(message));
  const dir = path.resolve(options.dataDir ?? dataDir());

  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new ServiceStartError(
      `服务启动失败：无法创建数据目录（${dir}）。原因：${messageOf(err)}。请检查该目录的写权限或用 SYNAPTEX_HOME 指定可写目录。`,
      { code: 'ECONFIG', cause: err },
    );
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
        `服务启动失败：配置无法加载（${configPath}）。原因：${messageOf(err)}。请检查 config.json，或用 synaptex init 重建默认配置。`,
        { code: 'ECONFIG', cause: err },
      );
    }
  }

  const host = options.host ?? config.server.host;
  const port = options.port ?? config.server.port;
  // S1：只 bind 回环，非回环 host 直接可见报错（不 warn 后继续监听公网）。
  if (!isLoopbackHost(host)) {
    throw new ServiceStartError(
      `服务启动失败：只允许监听回环地址（127.0.0.1 / ::1 / localhost），实际 host=${host}。原因：本服务只面向本机。请修改 config.json 的 server.host 或使用默认值后重试。`,
      { code: 'EHOST' },
    );
  }

  const lock: InstanceLock = await acquireInstanceLock({
    dir,
    host,
    port,
    ...(options.lockFile === undefined ? {} : { lockFile: options.lockFile }),
    info,
    error,
  });

  let server: Server | undefined;
  let index: IndexStore | undefined;
  let answer: DisposableAnswer | undefined;
  let tools: readonly FederationTool[] = [];

  let closing: Promise<void> | undefined;
  // close() 契约是「不抛」：注入的 error logger 本身抛错不得中断释放链（尤其锁）。
  const safeError = (message: string): void => {
    try {
      error(message);
    } catch {
      // 日志通道异常不得影响资源释放。
    }
  };
  const doClose = async (): Promise<void> => {
    // 1) HTTP：停止接收 + 关空闲 keep-alive，等在途请求结束。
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
    // 2) answer / DSH：漏这步会残留 fiber/定时器，进程不退出。
    try {
      await answer?.dispose?.();
    } catch (err) {
      safeError(`关闭 answer 失败: ${messageOf(err)}`);
    }
    // 3) index.db
    try {
      index?.close();
    } catch (err) {
      safeError(`关闭索引失败: ${messageOf(err)}`);
    }
    // 4) memoryTools（server 'close' 钩子可能已关；closeMemoryTools 幂等且不抛）。
    try {
      await closeMemoryTools(tools);
    } catch (err) {
      safeError(`关闭记忆工具失败: ${messageOf(err)}`);
    }
    // 5) 锁（最后；只删自己 pid 的锁）。释放失败也不得让 close() 抛出。
    try {
      await lock.release();
    } catch (err) {
      safeError(`释放单实例锁失败: ${messageOf(err)}`);
    }
  };
  const close = (): Promise<void> => (closing ??= doClose());

  try {
    index = openIndex(dir);
    const scope = resolveGatewayScope(config, error);
    const input: AssembleInput = { config, dataDir: dir, sections: index, scope };
    // 只构造裸 gateway：联邦 wrapper 由 createHttpServer 安装一次（单层）。
    const gateway = options.createGateway?.(input) ?? buildGateway(config, scope, index);
    tools = options.createMemoryTools?.(config) ?? createMemoryTools(config);
    answer = options.createAnswer
      ? options.createAnswer({ ...input, gateway })
      : buildAnswerService(config, index, gateway, error, path.join(dir, 'dsh-home'));

    server = createHttpServer({
      gateway,
      config,
      ...(index === undefined ? {} : { index }),
      ...(answer === undefined ? {} : { answer }),
      memoryTools: tools,
      ...(scope.defaultProject === undefined ? {} : { defaultProject: scope.defaultProject }),
      ...(options.log === undefined ? {} : { log: options.log }),
    });

    const bound = await listen(server, host, port);
    await lock.update({ host: bound.host, port: bound.port, url: bound.url });

    info(`Synaptex 已启动: ${bound.url}`);
    info(
      `OpenViking: ${config.openviking.baseUrl} (kbUri=${config.openviking.kbUri}, project=${config.openviking.project})`,
    );
    info(
      index
        ? `索引: ${index.counts().documents} docs / ${index.counts().sections} sections`
        : '索引: 未构建（实时查 OpenViking）',
    );
    info(`LLM answer: ${answer ? `on (DSH/${config.llm?.model ?? 'unknown'})` : 'off（/api/answer 需要 LLM key）'}`);
    logFederationBanner(config, tools, info);

    return {
      url: bound.url,
      host: bound.host,
      port: bound.port,
      dataDir: dir,
      server,
      close,
    };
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
