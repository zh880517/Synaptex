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
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(runtime?.current() ?? routed, req, res);
  });
  const memoryToolsOf = (): readonly FederationTool[] =>
    runtime?.current().memoryTools ?? options.memoryTools ?? [];
  // 静态模式：非空才注册（原有语义）；运行期模式：工具可能在建 server 之后才出现，一律注册。
  if (runtime !== undefined || (options.memoryTools?.length ?? 0) > 0) {
    // server 关闭即关闭记忆工具（MCP Client/子进程不泄漏）；幂等，服务关闭路径也会再关一次。
    server.once('close', () => {
      void closeMemoryTools(memoryToolsOf());
    });
  }
  return server;
}
