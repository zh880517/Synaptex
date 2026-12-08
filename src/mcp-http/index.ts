/**
 * `src/mcp-http` 的稳定导出面。
 *
 * 现状：`src/server/router.ts` 从这里取 `handleMcpRequest`；测试从这里取 `MCP_ALLOWED_METHOD`
 * 等常量（405 的 `allow` 断言不写死字符串，避免与实现漂移）。
 *
 * 五个导出全部是运行期值（常量 / 工厂 / 处理函数），因此本文件**没有** `export type`：
 * 传输类型 `StreamableHTTPServerTransport` 只在 `transport.ts` 出现，保持「SDK 传输实现
 * 唯一耦合点」这条不变式；`HttpServerOptions`/`HttpIndex` 等类型仍从 `src/server/index.ts` 取。
 */
export { handleMcpRequest } from './handler.js';
export {
  MCP_ALLOWED_METHOD,
  MCP_PATH,
  NO_INDEX_SECTIONS,
  createStatelessTransport,
} from './transport.js';
