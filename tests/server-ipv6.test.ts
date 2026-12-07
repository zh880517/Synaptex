/**
 * T1 独立验证（审查 I-1 回归）：`host:'localhost'` 实际绑定 IPv6 回环时，
 * `ServiceHandle.url` 必须是可被 `new URL()` / `fetch()` 解析的合法 URL（`http://[::1]:port`）。
 *
 * 本机实测 `dns.lookup('localhost')` 先返回 `::1`，`listen(0,'localhost')` 绑定 `::1`；
 * 若某机器 localhost 解析为 127.0.0.1，则跳过「方括号」断言并在测试诊断里说明（仍断言 URL 合法）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

function fakeGateway(): GatewayRunner {
  return {
    async search(query: string): Promise<SearchResponse> {
      return { query, results: [], latencyMs: 1, degraded: false };
    },
  };
}

it('I-1 回归：host=localhost 的 service.url 可被 new URL/fetch 解析且 /health 200', async (t) => {
  const dir = makeTempDir('server-ipv6-url-');
  let service: ServiceHandle | undefined;
  try {
    service = await startService({
      config: defaultConfig(),
      dataDir: dir,
      host: 'localhost',
      port: 0,
      createGateway: () => fakeGateway(),
      createAnswer: () => undefined,
      info: () => {},
      error: () => {},
    });
    const handle = service;
    t.diagnostic(`bound host=${handle.host} port=${handle.port} url=${handle.url}`);

    // 1) 合法 URL：旧实现 `http://::1:<port>` 在这里直接抛 TypeError。
    const parsed = new URL(handle.url);
    assert.equal(parsed.protocol, 'http:');
    assert.equal(Number(parsed.port), handle.port);
    assert.doesNotThrow(() => new URL(`${handle.url}/health`));

    // 2) 真实 HTTP 请求：fetch 按 service.url 拼地址必须 200。
    const res = await fetch(`${handle.url}/health`);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { status: string }).status, 'ok');

    // 3) 锁文件里的 host/url 与 handle 一致（listen 后的实际绑定，不是原始请求值）。
    const lock = JSON.parse(readFileSync(path.join(dir, 'synaptex.lock'), 'utf8')) as {
      host: string;
      port: number;
      url: string;
    };
    assert.equal(lock.host, handle.host);
    assert.equal(lock.port, handle.port);
    assert.equal(lock.url, handle.url);

    // 4) IPv6 回环：URL 必须是 `http://[::1]:port`（带方括号）。
    if (handle.host.includes(':')) {
      assert.equal(handle.url, `http://[::1]:${handle.port}`);
      assert.equal(parsed.hostname, '[::1]');
    } else {
      t.diagnostic(`本机 localhost 解析为 ${handle.host}（非 IPv6），跳过方括号断言`);
    }
  } finally {
    if (service !== undefined) await service.close();
    cleanupTempDir(dir);
  }
});
