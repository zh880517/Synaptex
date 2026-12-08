/**
 * `/mcp` 的传输层（M2 T6）：常量 + 无状态传输工厂。
 *
 * 这里是对 `@modelcontextprotocol/sdk` 传输实现的**唯一**耦合点（禁依赖规则好审）：
 * - 无状态（`sessionIdGenerator: undefined`）：不产生 `Mcp-Session-Id`、不做 session 校验，
 *   面向 DSH 单客户端/托盘宿主场景；
 * - JSON 响应模式（`enableJsonResponse: true`）：POST 直接回 `application/json`，不开 SSE 流、
 *   不 arm keep-alive 定时器，测试可直接断言 `content-type` 与响应体；
 * - **每请求必须新建 transport**（SDK 硬约束）：无 session 的 transport 复用第二次会直接抛
 *   `Stateless transport cannot be reused across requests.`。
 *
 * body 由 SDK 自读（缺省上限 4 MiB，`requestBody.js`），本层**不**调用 `readJsonObject`，
 * 因此既有 64KB（/api/search）与 256KB（控制台）语义完全不受影响。
 */
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { SectionStore } from '../types.js';

/** `/mcp` 的精确路径（不做尾斜杠归一：`/mcp/` 落回 router 原来的 404）。 */
export const MCP_PATH = '/mcp';

/** `/mcp` 唯一接受的方法（GET/DELETE 等一律 405 —— 无 SSE、无 session 终止语义）。 */
export const MCP_ALLOWED_METHOD = 'POST';

/**
 * 缺 `index` 时的空章节源：`synaptex_expand` 走 `src/mcp.ts` 既有分支，
 * 返回与 stdio 同款 `section not found: uri#heading`（不改工具契约）。
 */
export const NO_INDEX_SECTIONS: SectionStore = {
  getSections: () => null,
};

/** 新建一个无状态、JSON 响应的 Streamable HTTP 传输（每请求一个，SDK 硬约束）。 */
export function createStatelessTransport(): StreamableHTTPServerTransport {
  return new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
}
