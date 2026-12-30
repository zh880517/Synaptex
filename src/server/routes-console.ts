/**
 * 控制台级路由 + 页面/静态分发（T5 §1.6/§4）。
 *
 *   GET  /api/settings/overview   （`?probe=1` 才探测 OpenViking）
 *   GET  /api/logs                （P4：进程内日志缓冲）
 *   GET /api/projects、POST /api/projects/* （项目管理与接入）
 *   GET  /api/sessions            （恒返回 supported:false，不假装有数据）
 *   POST /api/shutdown            （先写 202，再在响应 flush 后优雅退出）
 *   GET|HEAD /   （302 到 `/settings#overview`）
 *   GET|HEAD /settings、/<asset>   （`web/` 目录服务）
 *   GET|HEAD /sessions               （旧入口 → 302 `/settings#sessions`，不再提供独立旧页）
 *
 * 404 语义是硬约束：页面/资源失败一律 `return false` 落回 router 的原 404 表达式
 * （`{error:'not found', path}`，`tests/http.test.ts` 逐字锁定），本文件**不新写** 404 分支。
 * `/mcp` 由 `src/mcp-http` 在 `router.ts` 的**更早分支**处理（先于本分发）；本文件只认精确页路由
 * 与白名单扩展名，不负责 MCP 端点。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CONSOLE_UNAVAILABLE_MESSAGE,
  sendApiError,
  sendApiErrorFrom,
  sendApiMethodNotAllowed,
} from './api-errors.js';
import { guardWriteRequest, requestOrigin } from './csrf.js';
import { readJsonObject, parseSearchRequest } from './request.js';
import { browseFolders } from '../integration/folders.js';
import { validateWorkspaceInput } from '../workspace/store.js';
import { markdownPreview } from '../workspace/markdown-preview.js';
import { markdownTitle } from '../kb/section.js';
import { buildSettingsOverview, SESSIONS_REASON } from './overview.js';
import { resolveSources } from '../config.js';
import { sourceOrigin } from '../kb/pointer.js';
import { sendBytes, sendJson } from './respond.js';
import { readWebAsset, resolveAsset, resolvePage } from './static.js';
import type { WebAsset } from './static.js';
import type { HttpServerOptions } from './types.js';

/** 只加在无内联脚本/样式的服务台上（Q9）；`/` 是内联脚本页，加 CSP 只能 `'unsafe-inline'`，无意义。 */
const PAGE_CSP = "default-src 'self'; base-uri 'none'; form-action 'self'";
const CSP_PAGES: ReadonlySet<string> = new Set(['/settings']);

/** 静态资源通用安全头（防 MIME 嗅探 + 不外泄 referrer）。 */
const STATIC_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function methodOf(req: IncomingMessage): string {
  return (req.method ?? 'GET').toUpperCase();
}

function isReadMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

function sendAsset(res: ServerResponse, asset: WebAsset, body: Buffer, csp: boolean): void {
  sendBytes(res, body, {
    contentType: asset.mime,
    headers: csp ? { ...STATIC_HEADERS, 'content-security-policy': PAGE_CSP } : { ...STATIC_HEADERS },
  });
}

/** 页面与静态资源；返回 false = 不是本层能提供的东西（交给 router 的 JSON 404）。 */
async function serveStatic(
  res: ServerResponse,
  pathname: string,
  method: string,
): Promise<boolean> {
  const page = resolvePage(pathname);
  if (page !== undefined) {
    // 精确页路由：方法先判（POST /settings → 405），再读文件（失败 → 404）。
    if (!isReadMethod(method)) {
      sendApiMethodNotAllowed(res, 'GET');
      return true;
    }
    const body = await readWebAsset(page);
    if (body === undefined) return false;
    sendAsset(res, page, body, CSP_PAGES.has(pathname));
    return true;
  }

  const asset = resolveAsset(pathname);
  if (asset === undefined) return false;
  const body = await readWebAsset(asset);
  // 不存在 / 越界 / 扩展名不在白名单：统一落到 router 的 404（不区分"不存在"与"越界"）。
  if (body === undefined) return false;
  if (!isReadMethod(method)) {
    sendApiMethodNotAllowed(res, 'GET');
    return true;
  }
  sendAsset(res, asset, body, false);
  return true;
}

/** 控制台诊断日志通道（`deps.log`，由 `startService` 注入 `info`）。 */
type ConsoleLog = ((line: string) => void) | undefined;

/** 写诊断：日志通道自身抛错不得影响请求处理（F6：`log` 的唯一用途）。 */
function logDiagnostic(log: ConsoleLog, message: string): void {
  if (log === undefined) return;
  try {
    log(message);
  } catch {
    // 忽略：诊断通道异常不影响响应。
  }
}

/** 响应已 flush 后再触发关闭：不阻塞在途请求、也不让关闭动作发生在响应之前。 */
function scheduleShutdown(shutdown: () => void | Promise<void>, log: ConsoleLog): void {
  try {
    const result = shutdown();
    if (result !== undefined) {
      void result.catch((err: unknown) => {
        logDiagnostic(log, `[synaptex] shutdown 失败：${err instanceof Error ? err.message : String(err)}`);
      });
    }
  } catch (err) {
    // 关闭钩子异常不得冒泡到请求处理（close() 自身契约是不抛），但要有诊断。
    logDiagnostic(log, `[synaptex] shutdown 调用失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 控制台级路由 + 页面/静态分发。返回 true = 已写响应。
 */
export async function handleConsoleRequest(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<boolean> {
  const pathname = url.pathname;
  const method = methodOf(req);

  try {
    if (pathname === '/') {
      if (!isReadMethod(method)) {
        sendApiMethodNotAllowed(res, 'GET');
        return true;
      }
      res.writeHead(302, {
        location: '/settings#overview',
        'cache-control': 'no-store',
        ...STATIC_HEADERS,
      });
      res.end();
      return true;
    }

    if (pathname === '/api/knowledge' || pathname === '/api/knowledge/document') {
      if (!isReadMethod(method)) {
        sendApiMethodNotAllowed(res, 'GET');
        return true;
      }
      const index = options.index as (HttpServerOptions['index'] & {
        listDocumentUris?: (sourceId?: string) => string[];
        getDocument?: (uri: string, sourceId?: string) => {
          origin: string | null; contentHash: string; content: string; modTime: string | null;
          size: number; sourceId: string; project: string;
        } | null;
      }) | undefined;
      const sources = resolveSources(options.config).map(source => ({
        id: source.id, project: source.project, scope: source.scope, origin: sourceOrigin(source),
      }));
      if (pathname.endsWith('/document')) {
        if (!index?.getDocument || !index.getSections) {
          sendApiError(res, 503, 'EUNAVAILABLE', CONSOLE_UNAVAILABLE_MESSAGE);
          return true;
        }
        const uri = url.searchParams.get('uri');
        const sourceId = url.searchParams.get('source') ?? undefined;
        if (!uri) {
          sendApiError(res, 400, 'EINVALID', '缺少文档 URI。');
          return true;
        }
        const document = index.getDocument!(uri, sourceId);
        const configured = document ? sources.find(source => source.id === document.sourceId) : undefined;
        if (!document || !configured || document.origin === null || document.origin !== configured.origin) {
          sendApiError(res, 404, 'EINVALID', '文档不存在或不在当前索引范围。');
          return true;
        }
        sendJson(res, 200, {
          uri, source: document.sourceId, size: document.size, modTime: document.modTime,
          sections: index.getSections!(uri, document.sourceId, document.origin) ?? [],
          content: document.content,
        });
        return true;
      }
      if (!index?.listDocumentUris || !index.getDocument || !index.getSections) {
        sendJson(res, 200, { sources, documents: [] });
        return true;
      }
      const sourceFilter = url.searchParams.get('source') ?? undefined;
      const selected = sourceFilter ? sources.filter(source => source.id === sourceFilter) : sources;
      const documents = selected.flatMap(source => index.listDocumentUris!(source.id).map(uri => {
        const document = index.getDocument!(uri, source.id);
        if (!document || document.origin === null || document.origin !== source.origin) return undefined;
        const sections = index.getSections!(uri, source.id, document?.origin ?? undefined) ?? [];
        return { uri, source: source.id, title: markdownTitle(document.content) ?? sections[0]?.heading ?? uri, sections: sections.length };
      }).filter((item): item is { uri: string; source: string; title: string; sections: number } => item !== undefined));
      sendJson(res, 200, { sources, documents });
      return true;
    }
    if (pathname === '/api/updates') {
      const updates = options.console?.updates;
      if (isReadMethod(method)) {
        sendJson(res, 200, updates?.view() ?? { enabled: false });
      } else if (method !== 'POST') sendApiMethodNotAllowed(res, 'GET, POST');
      else if (!guardWriteRequest(req,res)) {
        if (!updates) sendApiError(res,503,'EUNAVAILABLE','此安装不支持在线更新');
        else {
          const body = await readJsonObject(req);
          try {
            if (typeof body.action !== 'string' || body.action === 'automatic') throw Error('不支持的操作');
            sendJson(res,200,await updates.action(body.action,body.value));
          } catch (e) { sendApiError(res,400,'EINVALID',e instanceof Error ? e.message.slice(0,180) : '更新失败'); }
        }
      }
      return true;
    }
    if (pathname === '/api/workspace-docs' || pathname === '/api/workspace-docs/search'
      || pathname === '/api/workspace-docs/preview') {
      const list = pathname === '/api/workspace-docs';
      if (list ? !isReadMethod(method) : method !== 'POST') {
        sendApiMethodNotAllowed(res, list ? 'GET' : 'POST');
        return true;
      }
      if (!list && guardWriteRequest(req, res)) return true;
      const documents = options.console?.documents;
      if (!documents) {
        sendApiError(res, 503, 'EUNAVAILABLE', CONSOLE_UNAVAILABLE_MESSAGE);
        return true;
      }
      if (list) {
        const workspace = url.searchParams.get('workspace');
        if (workspace === null) {
          sendJson(res, 200, { workspaces: documents.workspaces() });
          return true;
        }
        const root = validateWorkspaceInput(workspace);
        if (!root.ok) {
          sendApiError(res, 400, 'EINVALID', root.message);
          return true;
        }
        try {
          sendJson(res, 200, {
            workspaces: documents.workspaces(),
            documents: await documents.documents(root.path),
          });
        } catch {
          sendApiError(res, 503, 'EINDEX', '工作区文档索引不可用，请检查 .synaptex/config.json、来源授权和目录权限。');
        }
        return true;
      }
      const body = await readJsonObject(req);
      const root = validateWorkspaceInput(body.workspace);
      if (!root.ok) {
        sendApiError(res, 400, 'EINVALID', root.message);
        return true;
      }
      const search = pathname.endsWith('/search') ? parseSearchRequest(body) : undefined;
      try {
        if (search) {
          const gateway = await documents.resolve(root.path, options.config.gateway);
          if (!gateway) sendApiError(res, 400, 'EINVALID', '请先在工作区根目录添加 .synaptex/config.json。');
          else sendJson(res, 200, await gateway.search(search.query, search.topK));
        } else if (typeof body.uri !== 'string' || !body.uri ||
          (body.sectionId !== undefined && (typeof body.sectionId !== 'string' || !body.sectionId))) {
          sendApiError(res, 400, 'EINVALID', '无效的工作区文档指针。');
        } else {
          const doc = await documents.document(root.path, body.uri, body.sectionId);
          if (!doc) sendApiError(res, 409, 'ECONFLICT', '文档已变更或不在当前工作区，请重新检索。');
          else sendJson(res, 200, { path: doc.path, nodes: markdownPreview(doc.content) });
        }
      } catch (error) {
        if (error instanceof RangeError) sendApiError(res, 413, 'ETOOLARGE', '文档过大或结构过于复杂，无法预览。');
        else sendApiError(res, 503, 'EINDEX', '工作区文档索引不可用，请检查 .synaptex/config.json、文档格式和目录权限。');
      }
      return true;
    }

    if (pathname === '/api/settings/overview') {
      if (!isReadMethod(method)) {
        sendApiMethodNotAllowed(res, 'GET');
        return true;
      }
      const deps = options.console;
      if (deps === undefined) {
        sendApiError(res, 503, 'EUNAVAILABLE', CONSOLE_UNAVAILABLE_MESSAGE);
        return true;
      }
      sendJson(res, 200, await buildSettingsOverview({ deps, options, req }));
      return true;
    }

    if (pathname === '/api/projects' || pathname.startsWith('/api/projects/')) {
      const list = pathname === '/api/projects';
      if (list ? !isReadMethod(method) : method !== 'POST') {
        sendApiMethodNotAllowed(res, list ? 'GET' : 'POST');
        return true;
      }
      if (!list && guardWriteRequest(req, res)) return true;
      const projects = options.console?.projects;
      const origin = requestOrigin(req);
      if (!projects || !origin) {
        sendApiError(res, 503, 'EUNAVAILABLE', CONSOLE_UNAVAILABLE_MESSAGE);
        return true;
      }
      if (list) {
        sendJson(res, 200, { projects: projects.list() });
        return true;
      }
      const body = await readJsonObject(req);
      if (pathname === '/api/projects/prepare-folder' || pathname === '/api/projects/folders') {
        // 仅开放给本机控制台。guardWriteRequest 已校验 Origin 的协议、回环主机和端口。
        if (!req.headers.origin || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
          sendApiError(res, 403, 'EFORBIDDEN', '请在本机服务台中选择目录。');
          return true;
        }
        if (pathname === '/api/projects/folders') {
          const workspace = body.id === undefined ? undefined : projects.find(body.id).path;
          sendJson(res, 200, await browseFolders(body, workspace, options.console?.dataDir));
        } else {
          sendJson(res, 200, projects.prepareFolder(body));
        }
      } else if (pathname === '/api/projects/pick-folder') {
        const controller = new AbortController();
        const close = () => controller.abort();
        res.once('close', close);
        try {
          const result = await projects.chooseFolder(body.id, controller.signal, body.source === true);
          if (!res.destroyed) sendJson(res, 200, result);
        } catch (err) {
          if (!controller.signal.aborted) throw err;
        } finally {
          res.off('close', close);
        }
      } else {
        sendJson(res, 200, await projects.action(pathname.slice('/api/projects/'.length), body, origin.url, options.console?.documents));
      }
      return true;
    }

    if (pathname === '/api/sessions') {
      if (!isReadMethod(method)) {
        sendApiMethodNotAllowed(res, 'GET');
        return true;
      }
      const history = options.console?.history;
      if (!history) {
        // 兼容未装配历史库的测试替身与旧宿主。
        sendJson(res, 200, { supported: false, reason: SESSIONS_REASON, items: [] });
      } else {
        const limit = url.searchParams.get('limit') ?? undefined;
        const kind = url.searchParams.get('kind');
        if (kind !== null && kind !== 'dsh' && kind !== 'ai') {
          sendApiError(res, 400, 'EINVALID', '会话类型只能是 dsh 或 ai。');
        } else {
          const items = history.list(kind === null ? undefined : kind, limit);
          sendJson(res, 200, {
            supported: true,
            items,
            dsh: kind === 'ai' ? [] : history.list('dsh', limit),
            ai: kind === 'dsh' ? [] : history.list('ai', limit),
          });
        }
      }
      return true;
    }

    if (pathname === '/api/shutdown') {
      if (method !== 'POST') {
        sendApiMethodNotAllowed(res, 'POST');
        return true;
      }
      if (guardWriteRequest(req, res)) return true;
      const shutdown = options.console?.shutdown;
      if (shutdown === undefined) {
        sendApiError(res, 503, 'EUNAVAILABLE', CONSOLE_UNAVAILABLE_MESSAGE);
        return true;
      }
      // 先挂 finish 再写响应：保证关闭动作一定发生在响应 flush 之后。
      res.once('finish', () => {
        setImmediate(() => scheduleShutdown(shutdown, options.console?.log));
      });
      sendJson(res, 202, { ok: true, closing: true });
      return true;
    }

    if (pathname === '/api/logs') {
      if (!isReadMethod(method)) {
        sendApiMethodNotAllowed(res, 'GET');
        return true;
      }
      const logs = options.console?.logs;
      if (logs === undefined) {
        sendApiError(res, 503, 'EUNAVAILABLE', CONSOLE_UNAVAILABLE_MESSAGE);
        return true;
      }
      const source = url.searchParams.get('source');
      if (source !== null && source !== 'buffer') {
        sendApiError(res, 400, 'EINVALID', '日志来源不支持：source 只能是 buffer。', [
          { path: 'source', message: 'source 只能是 buffer' },
        ]);
        return true;
      }
      sendJson(res, 200, logs.logs({ limit: url.searchParams.get('limit') }));
      return true;
    }

    // 旧会话页入口：会话已作为服务台主区视图（#sessions）提供，旧 URL 只做兼容跳转。
    if (pathname === '/sessions') {
      if (!isReadMethod(method)) {
        sendApiMethodNotAllowed(res, 'GET');
        return true;
      }
      res.writeHead(302, {
        location: '/settings#sessions',
        'cache-control': 'no-store',
        ...STATIC_HEADERS,
      });
      res.end();
      return true;
    }

    // 页面路由表 + 静态资源；解析不到一律 false → router 的 JSON 404（含全部 /api 未命中路径）。
    return await serveStatic(res, pathname, method);
  } catch (err) {
    sendApiErrorFrom(res, err);
    return true;
  }
}


