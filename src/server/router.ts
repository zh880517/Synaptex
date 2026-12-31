import { matches, scopedSections, sourceOrigin } from '../kb/pointer.js';
import { resolveSources, resolveDefaultProject } from '../config.js';
/**
 * HTTP 路由表 + 兜底错误处理（拆分自 `src/http.ts` 的 `handleRequest`）。
 *
 * 分支顺序、状态码、JSON 字段与拆分前逐字一致；既有 http/http-index/http-stats/federation-wiring
 * 测试锁定响应形状。这里只做路由与响应编排，不构造任何业务对象。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleMcpRequest } from '../mcp-http/index.js';
import { HttpError } from './errors.js';
import { emitHttpLog, truncateLogQuery } from './log.js';
import { emptyFeedbackCounts, emptyRetrievalStats } from './overview.js';
import {
  parseAnswerMode,
  parseFeedbackRequest,
  parseSearchRequest,
  parseScopes,
  parseSinceMs,
  readJsonObject,
} from './request.js';
import { sendJson, sendMethodNotAllowed } from './respond.js';
import { handleConsoleRequest } from './routes-console.js';
import { handleSettingsApi } from './routes-settings.js';
import type { HttpServerOptions } from './types.js';

export async function handleRequest(
  options: HttpServerOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const { gateway, config, index, answer } = options;

  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    if (pathname === '/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      sendJson(res, 200, {
        status: 'ok',
        project: config.openviking.project,
        kbUri: config.openviking.kbUri,
        serverTime: new Date().toISOString(),
      });
      return;
    }

    if (pathname === '/api/config') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      const payload: Record<string, unknown> = {
        openviking: {
          baseUrl: config.openviking.baseUrl,
          kbUri: config.openviking.kbUri,
          project: config.openviking.project,
        },
        gateway: {
          topK: config.gateway.topK,
        },
      };
      // 只有显式多 source 配置才返回脱敏来源；旧单 KB/单 source JSON 逐字不变。
      if (Array.isArray(config.sources) && config.sources.length > 1) {
        payload.sources = config.sources.map((source) => ({
          id: source.id,
          project: source.project,
          scope: source.scope,
          kbUri: source.kbUri,
        }));
      }
      sendJson(res, 200, payload);
      return;
    }

    if (pathname === '/api/section') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      if (!index) throw new HttpError(503, 'index is not built; section lookup unavailable');
      const uri = url.searchParams.get('uri') ?? '';
      const heading = url.searchParams.get('heading') ?? '';
      if (!uri || !heading) throw new HttpError(400, 'uri and heading are required');
      const project = url.searchParams.get('project') ?? options.defaultProject ?? resolveDefaultProject(config).project;
      const scopes = url.searchParams.has('scopes') ? parseScopes(url.searchParams.getAll('scopes')) : undefined;
      const sources = resolveSources(config)
        .filter(s => s.enabled && (!scopes || scopes.includes(s.scope)) && (s.scope === 'global' || s.project === project))
        .map(s => ({ id: s.id, origin: sourceOrigin(s) }));
      const found = matches(scopedSections(index, sources), uri, heading, url.searchParams.get('sectionId') ?? undefined);
      if (found.length > 1) throw new HttpError(409, 'ambiguous section; supply sectionId');
      const section = found[0];
      if (!section) throw new HttpError(404, 'section not found');
      sendJson(res, 200, section);
      return;
    }

    if (pathname === '/api/index/status') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      if (!index) {
        sendJson(res, 200, { built: false, documents: 0, sections: 0 });
        return;
      }
      const payload: Record<string, unknown> = { built: true, ...index.counts() };
      // 实际多 source 才追加 sources；单 source 保持旧 JSON 逐字不变（不按“能力是否存在”判断）。
      const bySource = index.countsBySource?.();
      if (bySource && bySource.length > 1) {
        payload.sources = bySource.map((item) => ({
          id: item.sourceId,
          documents: item.documents,
          sections: item.sections,
        }));
      }
      sendJson(res, 200, payload);
      return;
    }

    if (pathname === '/api/stats') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendMethodNotAllowed(res, 'GET');
        return;
      }
      const sinceMs = parseSinceMs(url.searchParams.get('since'));
      const window = sinceMs === undefined ? {} : { sinceMs };
      // 统计是只读的：无索引（或旧 fake index 未实现方法）时返回稳定零值，不写库。
      const retrieval = index?.retrievalStats ? index.retrievalStats(window) : emptyRetrievalStats();
      const feedback = index?.feedbackCounts ? index.feedbackCounts(window) : emptyFeedbackCounts();
      sendJson(res, 200, {
        since: sinceMs ?? null,
        retrieval,
        feedback,
      });
      return;
    }

    if (pathname === '/api/search') {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, 'POST');
        return;
      }
      const body = await readJsonObject(req);
      const { query, topK, context } = parseSearchRequest(body);
      // 传输层会追加 queryId。先复制完整响应，避免把 transport 字段写回 Gateway
      // 或联邦 wrapper 持有的对象，进而污染后续缓存命中。
      const response = cloneSearchResponseForTransport(await gateway.search(query, topK, context));
      if (index) {
        try {
          response.queryId = index.logRetrieval(
            query,
            JSON.stringify(response.results),
            response.latencyMs,
            response.degraded,
            // 日志记请求上下文，不用命中自身归属（global 命中的 project 不是调用方 project）。
            context,
          );
        } catch (err) {
          console.error('[synaptex] retrieval log failed:', err);
        }
      }
      // 结构化访问日志：一行 JSON（缺省 stderr）；query 截断，不含请求头/密钥。
      emitHttpLog(options, {
        event: 'search',
        query: truncateLogQuery(query),
        queryChars: query.length,
        project: context?.project ?? null,
        scopes: context?.scopes ? [...context.scopes] : null,
        degraded: response.degraded === true,
        partial: response.partial === true,
        latencyMs: response.latencyMs,
        resultCount: response.results.length,
        toolRefs: response.toolRefs?.length ?? 0,
      });
      sendJson(res, 200, response);
      return;
    }

    if (pathname === '/api/answer') {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, 'POST');
        return;
      }
      if (!answer) throw new HttpError(503, 'LLM answer is not configured');
      const body = await readJsonObject(req);
      const { query, topK, context } = parseSearchRequest(body);
      const mode = parseAnswerMode(body.mode);
      const result = await answer.answer(query, topK, mode, context);
      try {
        options.console?.history?.record({
          kind: 'ai',
          query,
          answer: result.answer.points.map(point => point.text).join('\n'),
          citations: result.answer.citations,
          latencyMs: result.latencyMs,
          status: result.abstain === undefined ? (result.degraded ? 'degraded' : 'ok') : 'abstained',
          project: context?.project,
        });
      } catch (err) {
        console.error('[synaptex] history record failed:', err);
      }
      if (index) {
        try {
          index.logRetrieval(
            query,
            JSON.stringify(result.results),
            result.latencyMs,
            result.degraded,
            context,
          );
        } catch (err) {
          console.error('[synaptex] answer log failed:', err);
        }
      }
      // 答案结构化日志：同 search 的通道/截断口径；额外带 mode/答案规模/弃权原因。
      emitHttpLog(options, {
        event: 'answer',
        query: truncateLogQuery(query),
        queryChars: query.length,
        project: context?.project ?? null,
        scopes: context?.scopes ? [...context.scopes] : null,
        mode: result.mode ?? mode ?? null,
        degraded: result.degraded === true,
        latencyMs: result.latencyMs,
        resultCount: result.results.length,
        answerChars: result.answer.chars,
        citations: result.answer.citations.length,
        abstain: result.abstain ?? null,
      });
      // HTTP /api/answer 契约保持不变：显式白名单序列化（MCP 回退用的 partial/sources 不外露）。
      sendJson(res, 200, {
        query: result.query,
        answer: result.answer,
        results: result.results,
        latencyMs: result.latencyMs,
        degraded: result.degraded,
        ...(result.mode === undefined ? {} : { mode: result.mode }),
        ...(result.error === undefined ? {} : { error: result.error }),
        ...(result.abstain === undefined ? {} : { abstain: result.abstain }),
      });
      return;
    }

    if (pathname === '/api/feedback') {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, 'POST');
        return;
      }
      if (!index) throw new HttpError(503, 'index is not built; feedback unavailable');
      const body = await readJsonObject(req);
      const { queryId, usedIds, negative } = parseFeedbackRequest(body);
      index.logFeedback(queryId, usedIds, negative);
      sendJson(res, 200, { ok: true });
      return;
    }

    // `/mcp`（M2 T6）：Streamable HTTP 端点，正式服务按注册地址绑定项目。必须在下面两条分发
    // 之前处理：控制台分发只认精确页路由与白名单扩展名，落到那里失败会变成 404 而不是 MCP 语义。
    if (await handleMcpRequest(options, req, res, url)) return;

    // T5 控制台：设置/索引 API（对象错误体）与页面/静态分发（失败落回下面同一 404）。
    if (await handleSettingsApi(options, req, res, url)) return;
    if (await handleConsoleRequest(options, req, res, url)) return;

    sendJson(res, 404, { error: 'not found', path: pathname });
  } catch (err) {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: err.message });
      return;
    }
    console.error('[synaptex] request failed:', err);
    sendJson(res, 500, { error: 'internal server error' });
  }
}

function cloneSearchResponseForTransport<T extends { results: unknown[] }>(response: T): T {
  return structuredClone(response);
}
