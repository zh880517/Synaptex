/**
 * `node:http` server 构造：路由 + 单层联邦包装 + 记忆工具关闭钩子。
 *
 * 两种模式：
 * - **静态**（缺省，行为逐字不变）：构造期把 `gateway` 包一次 `buildHttpSearchGateway`，
 *   之后每个请求复用同一份 options；
 * - **运行期**（T3 `runtime`）：每个请求取 `runtime.current()` 的快照（快照里 gateway 已预包，
 *   这里**不再**二次包装，否则联邦调用会重复），关闭钩子取"关闭那一刻"的快照。
 *
 * 监听地址/端口由调用方负责（`startService` 组装层 / 服务入口 `src/server/main.ts`；CLI 仅为内部维护面）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { FederationTool } from '../federation.js';
import { closeMemoryTools } from '../sources/index.js';
import { buildHttpSearchGateway } from './federated.js';
import { handleRequest } from './router.js';
import type { HttpServerOptions } from './types.js';

/** 本地检索 HTTP 服务；监听地址/端口由调用方负责。 */
export function createHttpServer(options: HttpServerOptions): Server {
  const runtime = options.runtime;
  // 静态模式：只有配置了记忆工具才安装 wrapper（关闭态/无工具时 gateway 引用不变、响应零额外键）。
  // 运行期模式：快照已由调用方预包（见 HttpRuntime 注释）。
  const routed: HttpServerOptions = runtime === undefined
    ? { ...options, gateway: buildHttpSearchGateway(options) }
    : options;
  /**
   * 每请求取一次快照。R-48 防御分支：`runtime.current()`（= service 层的 snapshot）已在 `startService`
   * 内兜底（`index.db` 不可读时降级），正常不会抛；这里再包一层是**回归护栏** ——
   * 一旦快照重新变成抛错源，也不能把异常抛进 `createServer` 回调（那会变成未捕获异常、进程退出），
   * 而是退回**构造期**静态快照 `routed`：它是 `createHttpServer()` 那一刻的 options
   * （可能是 stale 的 config / gateway / memoryTools，且运行期模式下未二次包联邦 wrapper），
   * 属「比崩好」的降级；仅当 `runtime.current()` 抛错时使用。
   * 日志只打一次（F6）：带 stack 便于定位，避免首次之后完全静默时无迹可查。
   */
  let snapshotFallback = false;
  const currentOptions = (): HttpServerOptions => {
    if (runtime === undefined) return routed;
    try {
      return runtime.current();
    } catch (err) {
      if (!snapshotFallback) {
        snapshotFallback = true;
        const detail = err instanceof Error
          ? (err.stack ?? `${err.name}: ${err.message}`)
          : String(err);
        console.error('[synaptex] 请求快照不可用，回退到构造期静态快照（可能 stale）:', detail);
      }
      return routed;
    }
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const snapshot = currentOptions();
    const updates = snapshot.console?.updates;
    if (!updates || req.method === 'GET' || req.method === 'HEAD') {
      void handleRequest(snapshot, req, res);
    } else if (updates.draining) {
      res.writeHead(503).end();
    } else {
      void updates.track(() => handleRequest(snapshot, req, res));
    }
  });
  const memoryToolsOf = (): readonly FederationTool[] =>
    currentOptions().memoryTools ?? options.memoryTools ?? [];
  // 静态模式：非空才注册（原有语义）；运行期模式：工具可能在建 server 之后才出现，一律注册。
  if (runtime !== undefined || (options.memoryTools?.length ?? 0) > 0) {
    // server 关闭即关闭记忆工具（MCP Client/子进程不泄漏）；幂等，服务关闭路径也会再关一次。
    server.once('close', () => {
      void closeMemoryTools(memoryToolsOf());
    });
  }
  return server;
}
