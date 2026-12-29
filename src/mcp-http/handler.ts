/**
 * 项目级 Streamable HTTP 处理。
 *
 * 契约（见 docs/development/architecture.md）：
 * - 正式服务要求项目地址，独立协议适配器使用 `/mcp`；其它路径返回 false（后续分发/404 逐字不变）；
 * - 只接受 POST，其它方法走**旧** `sendMethodNotAllowed`（字符串体 + `allow: POST`）——
 *   `/mcp` 是协议端点，非 POST 属传输层语义，不套 T5 控制台的 `{error:{code,message}}`；
 * - 不复用 T5 CSRF：DSH 客户端不带 `X-Synaptex-Request`/`Origin`（实测），浏览器侧由 SDK 强制的
 *   `content-type: application/json` + 无 CORS 头挡住；
 * - 每请求现场 `createMcpServer(当前快照)` + 新建无状态 transport（SDK 硬约束，不复用）；
 * - 工具在进程内执行：`gateway` 就是快照里已预包联邦的 gateway，`answer` 是同一
 *   `AnswerService`，`index` 直接作为 `SectionStore`；协议层不独立启动 DSH；
 * - 响应与错误体归 SDK（JSON-RPC）；只有兜底异常才由本层写 500 `-32603`（固定文案）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createMcpServer } from '../mcp.js';
import { sendJson, sendMethodNotAllowed } from '../server/respond.js';
import type { HttpServerOptions } from '../server/types.js';
import {
  MCP_ALLOWED_METHOD,
  MCP_PATH,
  NO_INDEX_SECTIONS,
  createStatelessTransport,
} from './transport.js';

/** 兜底异常的 JSON-RPC 错误体（固定文案，不回显 `err.message`）。 */
const MCP_INTERNAL_ERROR_BODY = {
  jsonrpc: '2.0',
  id: null,
  error: { code: -32603, message: 'internal error' },
} as const;

/**
 * 处理 `/mcp`。返回 true = 已写响应；false = 不是 `/mcp`（调用方继续分发）。
 *
 * 生命周期：`res.once('close')` 清理（幂等）在 connect 之前注册，异常路径也会回收
 * transport/server；请求结束即释放，不存在长生命周期 transport 抱住旧快照。
 */
export async function handleMcpRequest(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  const projects = options.console?.projects;
  const match = projects && /^\/mcp\/([a-f0-9-]{36})$/.exec(url.pathname);
  if (!match && url.pathname !== MCP_PATH) return false;
  if (process.platform === 'win32' && process.env.SYNAPTEX_WINDOWS_EXE) {
    sendJson(res, 410, { error: '独立版请通过 Synaptex.exe mcp 使用 stdio 接入。' });
    return true;
  }
  let boundWorkspace: string | undefined;
  let boundProject: { id: string; path: string; currentPath?: string; aliases?: string[]; name?: string } | undefined;
  if (projects) {
    if (!match) {
      sendJson(res, 410, { error: '全局 MCP 已停用，请在 Synaptex 工作区概览重新接入。' });
      return true;
    }
    try {
      const project = projects.find(match[1]);
      boundProject = project;
      boundWorkspace = project.path;
    } catch {
      sendJson(res, 404, { error: '工作区未注册或目录不可用。' });
      return true;
    }
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== MCP_ALLOWED_METHOD) {
    sendMethodNotAllowed(res, MCP_ALLOWED_METHOD);
    return true;
  }

  // 每请求一份：不缓存、不共享（stateless 的硬约束）。sections 缺省用空源保持 stdio 契约。
  const server = createMcpServer({
    gateway: options.gateway,
    boundWorkspace,
    sections: options.index ?? NO_INDEX_SECTIONS,
    ...(options.answer === undefined ? {} : { answer: options.answer }),
    ...(options.workspaceAnswer === undefined ? {} : { workspaceAnswer: options.workspaceAnswer }),
    ...(options.console?.history === undefined ? {} : { history: options.console.history }),
    ...(boundProject === undefined ? {} : { projectId: boundProject.id }),
    ...(boundProject === undefined ? {} : {
      projectDetails: () => ({
        project: {
          id: boundProject!.id,
          path: boundProject!.path,
          currentPath: boundProject!.currentPath ?? boundProject!.path,
          aliases: boundProject!.aliases ?? [],
          ...(boundProject!.name === undefined ? {} : { name: boundProject!.name }),
        },
        index: options.index?.counts() ?? { documents: 0, sections: 0 },
        mcp: { bound: true, tools: ['synaptex_answer', 'synaptex_project_configure'] },
      }),
      ...(options.console?.documents === undefined ? {} : {
        projectSourceAuthorized: (_root, source) => options.console!.documents!.grants.allowed(boundWorkspace!, source),
      }),
      projectRedirect: input => projects!.action(
        input.operation ?? input.action ?? 'redirect',
        { ...input, id: boundProject!.id },
        'http://127.0.0.1',
        options.console?.documents,
      ),
    }),
  });
  const transport = createStatelessTransport();

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    void server.close().catch(() => undefined);
  };
  // 先挂 close 再 connect/handleRequest：连接失败或客户端中断都能回收。
  res.once('close', cleanup);

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (err) {
    // 不打印请求体/头（可能含查询内容）；与 router 的兜底同风格。
    console.error('[synaptex] mcp request failed:', err);
    // 防御分支（正常不可达）：当前 SDK 适配层（@hono/node-server）会自行结束其内部异常对应的
    // 响应（且不保证是 JSON-RPC 体），此时 headersSent 为 true，本层只收尾不二次写；
    // 只有本层 connect/handleRequest 在 SDK 之外抛错（如通道被提前关闭）才会走到下面的 500。
    if (res.headersSent) {
      res.end();
      return true;
    }
    sendJson(res, 500, MCP_INTERNAL_ERROR_BODY);
  }
  return true;
}
