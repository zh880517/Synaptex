/**
 * `node:http` server 构造：路由 + 单层联邦包装 + 记忆工具关闭钩子。
 *
 * 监听地址/端口由调用方负责（CLI / startService 组装层）。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { closeMemoryTools } from '../sources/index.js';
import { buildHttpSearchGateway } from './federated.js';
import { handleRequest } from './router.js';
import type { HttpServerOptions } from './types.js';

/** 本地检索 HTTP 服务；监听地址/端口由调用方负责。 */
export function createHttpServer(options: HttpServerOptions): Server {
  // 只有配置了记忆工具才安装 wrapper：关闭态/无工具时 gateway 引用不变、响应零额外键。
  const routed: HttpServerOptions = { ...options, gateway: buildHttpSearchGateway(options) };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(routed, req, res);
  });
  const memoryTools = options.memoryTools;
  if (memoryTools !== undefined && memoryTools.length > 0) {
    // server 关闭即关闭记忆工具（MCP Client/子进程不泄漏）；幂等，服务关闭路径也会再关一次。
    server.once('close', () => {
      void closeMemoryTools(memoryTools);
    });
  }
  return server;
}
