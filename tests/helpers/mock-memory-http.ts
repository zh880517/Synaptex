/**
 * 测试用 mock 记忆 HTTP 服务（M1.3 T2）：真实 `node:http` server，随机端口，记录请求。
 *
 * 能力边界：
 * - 只监听 `127.0.0.1:0`（系统分配端口），不写文件、不依赖真实 OpenViking；
 * - 记录每个请求的 method/path/headers/body，供“只读请求形状”与“超时真中止”断言；
 * - `setHandler` 可在用例内切换响应（正常/500/非 JSON/延迟/空结果）；
 * - `close()` 关闭监听并强制断开残留连接（含超时用例里仍挂起的请求），避免测试挂住。
 */
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** 一条被 mock server 收到的请求（供断言）。 */
export interface RecordedMemoryRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  /** JSON 解析后的 body；非 JSON body 保留原始字符串。 */
  body: unknown;
  rawBody: string;
  /** 客户端在响应写完前断开连接（用于断言超时真的 abort 了请求）。 */
  aborted: boolean;
  /** 服务端已完成响应。 */
  responded: boolean;
}

export type MockMemoryHandler = (
  request: RecordedMemoryRequest,
  response: ServerResponse,
) => void | Promise<void>;

export interface MockMemoryHttpServer {
  /** `http://127.0.0.1:<随机端口>` 基址（无尾斜杠）。 */
  readonly url: string;
  /** 按到达顺序记录的全部请求。 */
  readonly requests: RecordedMemoryRequest[];
  /** 替换后续请求的 handler（不影响已收到的请求）。 */
  setHandler(handler: MockMemoryHandler): void;
  /** 关闭 server；幂等。 */
  close(): Promise<void>;
}

/** 缺省响应：200 + 空记忆结果（正常空结果是合法态）。 */
const defaultHandler: MockMemoryHandler = (_request, response) => {
  sendJson(response, { status: 'ok', result: { memories: [] } });
};

/** 写 JSON 响应；客户端已断开（超时 abort）时安全 no-op。 */
export function sendJson(response: ServerResponse, payload: unknown, status = 200): void {
  sendRaw(response, JSON.stringify(payload), status, 'application/json; charset=utf-8');
}

/** 写任意文本响应（非 JSON 用例）；客户端已断开时安全 no-op。 */
export function sendRaw(
  response: ServerResponse,
  body: string,
  status = 200,
  contentType = 'text/plain; charset=utf-8',
): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

function parseBody(rawBody: string): unknown {
  if (rawBody === '') return undefined;
  try {
    return JSON.parse(rawBody) as unknown;
  } catch {
    return rawBody;
  }
}

/** 启动 mock 记忆 HTTP server（随机端口）。 */
export async function startMockMemoryHttpServer(
  handler: MockMemoryHandler = defaultHandler,
): Promise<MockMemoryHttpServer> {
  let currentHandler: MockMemoryHandler = handler;
  const requests: RecordedMemoryRequest[] = [];
  let closed = false;

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const record: RecordedMemoryRequest = {
        method: request.method ?? '',
        path: request.url ?? '',
        headers: { ...request.headers },
        body: parseBody(rawBody),
        rawBody,
        aborted: false,
        responded: false,
      };
      requests.push(record);
      // 响应写完即正常结束；socket 在响应前关闭 → 客户端主动 abort（超时用例断言用）。
      const socket = request.socket;
      const onSocketClose = (): void => {
        if (!record.responded) record.aborted = true;
      };
      socket.once('close', onSocketClose);
      // 客户端 abort 后继续写会触发 response 'error'（EPIPE 等），必须吞掉否则测试进程崩。
      response.on('error', () => undefined);
      response.on('finish', () => {
        record.responded = true;
        socket.removeListener('close', onSocketClose);
      });
      let pending: void | Promise<void>;
      try {
        pending = currentHandler(record, response);
      } catch (error) {
        if (!response.headersSent) {
          sendRaw(response, `mock handler error: ${String(error)}`, 500);
        }
        return;
      }
      if (pending !== undefined && typeof (pending as Promise<void>).then === 'function') {
        void (pending as Promise<void>).catch(() => {
          if (!response.headersSent) sendRaw(response, 'mock handler rejected', 500);
        });
      }
    });
    request.on('error', () => undefined);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('mock 记忆 HTTP server 未获得监听端口');
  }
  const { port } = address as AddressInfo;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      // 强制断开 keep-alive / 超时用例里仍挂起的连接，保证 close 立刻完成不挂测试。
      server.closeAllConnections();
    });
  };

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setHandler(next: MockMemoryHandler): void {
      currentHandler = next;
    },
    close,
  };
}
