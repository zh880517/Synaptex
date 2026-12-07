/**
 * OpenViking HTTP mock（测试注入件，非 `.test.ts`，不会被 `node --test dist/tests` 当用例）。
 *
 * 端点形状与真实服务一致（`/health`、`/api/v1/fs/ls`、`/api/v1/content/read`、`/api/v1/search/find`），
 * 只绑定 `127.0.0.1:0`（内核分配端口），不监听外部地址、不写磁盘。
 * 用法：`const mock = await startOpenVikingMock({ docs: [...] })`；`finally` 里 `await mock.close()`。
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';

export interface MockDoc {
  uri: string;
  content: string;
  modTime?: string;
}

export interface OpenVikingMockOptions {
  /** 全部文档；`fs/ls` 按 `uri` 前缀归属知识库根。 */
  docs?: readonly MockDoc[];
  /** `fs/ls` 失败注入：返回非 undefined 时用该 HTTP 状态码失败。 */
  failLs?: (root: string) => number | undefined;
  /** `/health` 覆盖：`status` 为 HTTP 状态码（缺省 200），`body` 为原始响应体。 */
  health?: { status?: number; body?: string };
  /** 非 2xx 时的响应体（用于断言错误信息不泄漏/可读）。 */
  errorBody?: string;
  /** true = 永不响应（测试超时）；`close()` 会强制断开。 */
  hang?: boolean;
}

export interface OpenVikingMock {
  url: string;
  port: number;
  /** 请求序列（形如 `GET /api/v1/fs/ls`）+ 查询串（`withQuery`）。 */
  hits: string[];
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      text += chunk;
    });
    req.on('end', () => resolve(text));
    req.on('error', () => resolve(text));
  });
}

/** 启动 mock；调用方负责 `close()`。 */
export async function startOpenVikingMock(options: OpenVikingMockOptions = {}): Promise<OpenVikingMock> {
  const docs = options.docs ?? [];
  const hits: string[] = [];
  const sockets = new Set<import('node:net').Socket>();

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    hits.push(`${req.method ?? 'GET'} ${url.pathname}${url.search === '' ? '' : `${url.search}`}`);
    if (options.hang === true) return; // 不响应、不结束：由 close() 断开。

    const send = (status: number, body: unknown): void => {
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(text);
    };
    const fail = (status: number): void => {
      send(status, options.errorBody ?? JSON.stringify({ status: 'error', message: `mock ${status}` }));
    };

    if (url.pathname === '/health') {
      const status = options.health?.status ?? 200;
      if (status !== 200) {
        fail(status);
        return;
      }
      send(200, options.health?.body ?? JSON.stringify({ status: 'ok' }));
      return;
    }

    if (url.pathname === '/api/v1/fs/ls') {
      const root = url.searchParams.get('uri') ?? '';
      const injected = options.failLs?.(root);
      if (injected !== undefined) {
        fail(injected);
        return;
      }
      const rows = docs
        .filter((doc) => doc.uri.startsWith(root))
        .map((doc) => ({
          uri: doc.uri,
          modTime: doc.modTime ?? '2026-12-07T00:00:00Z',
          size: Buffer.byteLength(doc.content, 'utf8'),
          isDir: false,
        }));
      send(200, { status: 'ok', result: rows, has_more: false });
      return;
    }

    if (url.pathname === '/api/v1/content/read') {
      const uri = url.searchParams.get('uri') ?? '';
      const doc = docs.find((entry) => entry.uri === uri);
      if (doc === undefined) {
        fail(404);
        return;
      }
      send(200, { status: 'ok', result: doc.content });
      return;
    }

    if (url.pathname === '/api/v1/search/find') {
      void readBody(req).then((text) => {
        let target = '';
        try {
          target = String((JSON.parse(text) as { target_uri?: unknown }).target_uri ?? '');
        } catch {
          target = '';
        }
        const resources = docs
          .filter((doc) => target === '' || doc.uri.startsWith(target))
          .map((doc) => ({ uri: doc.uri, score: 1, content: doc.content }));
        send(200, { status: 'ok', result: { resources } });
      });
      return;
    }

    fail(404);
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    hits,
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
