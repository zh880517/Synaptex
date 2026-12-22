/**
 * 服务生命周期真实行为测试：`startService` 真实 socket 启动 → `/health` → `close()`。
 *
 * 断言口径（Lead 验收 T1-4）：
 * - GET /health 200、GET / 返回检索页 HTML（静态路径深度）；
 * - close() 幂等、端口可重绑、锁文件释放；
 * - 端口被占用时抛可见错误且不换端口；第二实例（同 dataDir）失败且第一个实例仍正常服务；
 * - 联邦只包一层（fake 记忆工具 search 恰好 1 次）；answer 用裸 gateway；
 * - 只 bind 回环（非回环 host 抛错）；不写用户目录（dataDir 全部是 makeTempDir）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import type { FederationTool } from '../src/federation.js';
import { ServiceAlreadyRunningError, ServiceStartError, formatServiceUrl, isLoopbackHost, startService } from '../src/service/index.js';
import type { ServiceHandle, StartServiceOptions } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchHit, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const BASE_CONFIG = defaultConfig();

const KB_RESULTS: SearchHit[] = [
  {
    uri: 'viking://resources/mlbb/battle/doc-1',
    heading: '章节 1',
    rank: 1,
    score: 0.9,
    lexical: 0.5,
    snippet: '片段 1',
  },
];

/** 不触网的假网关；记录调用便于断言 answer 用的是裸 gateway。 */
function makeFakeGateway(): GatewayRunner & { calls: number } {
  const gateway = {
    calls: 0,
    async search(query: string): Promise<SearchResponse> {
      gateway.calls += 1;
      return { query, results: KB_RESULTS, latencyMs: 2, degraded: false };
    },
  };
  return gateway;
}

interface Started {
  service: ServiceHandle;
  dir: string;
  info: string[];
  error: string[];
}

/**
 * 启动测试服务：dataDir 永远是 makeTempDir（`.tmp/tests/**`），端口 0（随机），
 * 缺省注入 fake gateway 且关闭 answer（不依赖 LLM key / 不 boot DSH）。
 */
async function startForTest(overrides: Partial<StartServiceOptions> = {}): Promise<Started> {
  const ownsDir = overrides.dataDir === undefined;
  const dir = overrides.dataDir ?? makeTempDir('server-lifecycle-');
  const info: string[] = [];
  const error: string[] = [];
  try {
    const service = await startService({
      config: BASE_CONFIG,
      dataDir: dir,
      port: 0,
      createGateway: () => makeFakeGateway(),
      createAnswer: () => undefined,
      info: (message) => info.push(message),
      error: (message) => error.push(message),
      ...overrides,
    });
    return { service, dir, info, error };
  } catch (err) {
    // 只清理由本次调用创建的临时目录；调用方注入的 dataDir（如单实例测试的 A）绝不能删。
    if (ownsDir) cleanupTempDir(dir);
    throw err;
  }
}

function lockPath(dir: string): string {
  return path.join(dir, 'synaptex.lock');
}

function readLockPayload(dir: string): { pid: number; host: string; port: number; url: string } {
  return JSON.parse(readFileSync(lockPath(dir), 'utf8')) as {
    pid: number;
    host: string;
    port: number;
    url: string;
  };
}

/** 取一个当前空闲的 127.0.0.1 端口（占用后立即释放）。 */
async function reservePort(): Promise<{ port: number; release: () => Promise<void> }> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    port,
    release: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function closeAndClean(started: Started): Promise<void> {
  await started.service.close();
  cleanupTempDir(started.dir);
}

describe('startService 生命周期', () => {
  it('启动后 GET /health 返回 200 与项目信息', async () => {
    const started = await startForTest();
    try {
      const res = await fetch(`${started.service.url}/health`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
      const body = (await res.json()) as {
        status: string;
        project: string;
        kbUri: string;
        serverTime: string;
      };
      assert.equal(body.status, 'ok');
      assert.equal(body.project, BASE_CONFIG.openviking.project);
      assert.equal(body.kbUri, BASE_CONFIG.openviking.kbUri);
      assert.equal(Number.isNaN(Date.parse(body.serverTime)), false);
      assert.equal(started.service.host, '127.0.0.1');
      assert.ok(started.service.port > 0);
      assert.equal(started.service.url, `http://127.0.0.1:${started.service.port}`);
    } finally {
      await closeAndClean(started);
    }
  });

  it('GET / 返回本地检索页 HTML（静态页路径深度正确）', async () => {
    const started = await startForTest();
    try {
      const res = await fetch(`${started.service.url}/`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
      const html = await res.text();
      assert.match(html, /Synaptex/);
      assert.match(html, /id="query"/);
      assert.match(html, /\/api\/search/);
    } finally {
      await closeAndClean(started);
    }
  });

  it('临时 dataDir 无索引时 /api/index/status 稳定响应，且不创建 index.db', async () => {
    const started = await startForTest();
    try {
      const res = await fetch(`${started.service.url}/api/index/status`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { built: false, documents: 0, sections: 0 });
      assert.equal(existsSync(path.join(started.dir, 'index.db')), false);
      // 锁文件只落在本次临时 dataDir（不写用户目录）。
      assert.equal(existsSync(lockPath(started.dir)), true);
    } finally {
      await closeAndClean(started);
    }
  });

  it('close() 幂等：并发/重复调用不抛，之后连接被拒、锁文件释放', async () => {
    const started = await startForTest();
    const url = started.service.url;
    try {
      const res = await fetch(`${url}/health`);
      assert.equal(res.status, 200);
      await Promise.all([started.service.close(), started.service.close()]);
      await started.service.close();
      // 连接必须失败（不是任意错误）：close 后端口不再接受连接。
      await assert.rejects(
        () => fetch(`${url}/health`),
        /fetch failed|ECONNREFUSED|connect|socket/i,
      );
      assert.equal(existsSync(lockPath(started.dir)), false);
    } finally {
      cleanupTempDir(started.dir);
    }
  });

  it('close() 后同端口可重新绑定（HTTP 释放干净）', async () => {
    const first = await startForTest();
    const port = first.service.port;
    await closeAndClean(first);

    let reused: Started | undefined;
    let lastError: unknown;
    for (let attempt = 0; attempt < 10 && reused === undefined; attempt += 1) {
      try {
        reused = await startForTest({ port });
      } catch (err) {
        lastError = err;
        if (!(err instanceof ServiceStartError) || err.code !== 'EADDRINUSE') throw err;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (reused === undefined) {
      assert.fail(`同端口 ${port} 未能重新绑定: ${String(lastError)}`);
    }
    try {
      assert.equal(reused.service.port, port);
      const res = await fetch(`${reused.service.url}/health`);
      assert.equal(res.status, 200);
    } finally {
      await closeAndClean(reused);
    }
  });

  it('端口被占用：抛 ServiceStartError(EADDRINUSE)、回滚干净、不换端口', async () => {
    const reserved = await reservePort();
    const dir = makeTempDir('server-eaddrinuse-');
    const error: string[] = [];
    try {
      await assert.rejects(
        () => startService({
          config: BASE_CONFIG,
          dataDir: dir,
          port: reserved.port,
          createGateway: () => makeFakeGateway(),
          createAnswer: () => undefined,
          info: () => {},
          error: (message) => error.push(message),
        }),
        (err: unknown) => {
          assert.ok(err instanceof ServiceStartError, `应抛 ServiceStartError，实际: ${String(err)}`);
          assert.equal(err.code, 'EADDRINUSE');
          assert.ok(
            err.message.includes(`http://127.0.0.1:${reserved.port}`),
            `错误应含实际地址: ${err.message}`,
          );
          assert.ok(err.message.includes('SYNAPTEX_PORT'), `错误应给出换端口提示: ${err.message}`);
          return true;
        },
      );
      // 回滚：锁已释放、无 index 句柄残留（同一 dataDir 可立刻再启动）。
      assert.equal(existsSync(lockPath(dir)), false);
      const retry = await startForTest({ dataDir: dir });
      try {
        const res = await fetch(`${retry.service.url}/health`);
        assert.equal(res.status, 200);
      } finally {
        await retry.service.close();
      }
    } finally {
      await reserved.release();
      cleanupTempDir(dir);
    }
  });

  it('第二实例（同 dataDir）失败且不影响第一个实例', async () => {
    const first = await startForTest();
    try {
      const profile = path.join(first.dir, 'dsh-profile', 'cordis.patch.yml');
      const bytes = readFileSync(profile);
      const lock = readLockPayload(first.dir);
      assert.equal(lock.pid, process.pid);
      await assert.rejects(
        () => startService({
          config: { ...BASE_CONFIG, llm: { ...BASE_CONFIG.llm!, model: 'rejected-instance' } },
          dataDir: first.dir,
          port: first.service.port,
          createGateway: () => makeFakeGateway(),
          createAnswer: () => undefined,
          info: () => {},
          error: () => {},
        }),
        (err: unknown) => {
          assert.ok(err instanceof ServiceAlreadyRunningError, `应抛 ServiceAlreadyRunningError，实际: ${String(err)}`);
          assert.equal(err.code, 'ELOCK');
          assert.ok(err.message.includes('已在运行'), err.message);
          assert.ok(err.message.includes(`pid=${process.pid}`), err.message);
          assert.ok(err.message.includes(lockPath(first.dir)), err.message);
          return true;
        },
      );
      // 第一个实例仍正常服务；锁文件未被删/改。
      const res = await fetch(`${first.service.url}/health`);
      assert.equal(res.status, 200);
      assert.deepEqual(readFileSync(profile), bytes, 'rejected instance cannot change the profile');
      const after = readLockPayload(first.dir);
      assert.equal(after.pid, process.pid);
      assert.equal(after.port, first.service.port);
    } finally {
      await closeAndClean(first);
    }
  });

  it('close() 后锁释放，同 dataDir 可再次启动', async () => {
    const first = await startForTest();
    const dir = first.dir;
    await first.service.close();
    assert.equal(existsSync(lockPath(dir)), false);
    const second = await startForTest({ dataDir: dir });
    try {
      const res = await fetch(`${second.service.url}/health`);
      assert.equal(res.status, 200);
    } finally {
      await second.service.close();
      cleanupTempDir(dir);
    }
  });

  it('陈旧锁（pid 已退出）被回收后再启动', async () => {
    const dir = makeTempDir('server-stale-lock-');
    try {
      writeFileSync(
        lockPath(dir),
        `${JSON.stringify({ pid: 2147483646, host: '127.0.0.1', port: 1, url: 'http://127.0.0.1:1', startedAt: new Date().toISOString() })}\n`,
        'utf8',
      );
      const started = await startForTest({ dataDir: dir });
      try {
        assert.ok(
          started.info.some((line) => line.includes('残留锁文件')),
          `info 应说明回收残留锁: ${started.info.join(' | ')}`,
        );
        assert.equal(readLockPayload(dir).pid, process.pid);
      } finally {
        await started.service.close();
      }
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('损坏锁文件（不可解析）被回收后再启动', async () => {
    const dir = makeTempDir('server-broken-lock-');
    try {
      writeFileSync(lockPath(dir), 'not-json', 'utf8');
      const started = await startForTest({ dataDir: dir });
      try {
        const payload = readLockPayload(dir);
        assert.equal(payload.pid, process.pid);
        assert.equal(payload.port, started.service.port);
      } finally {
        await started.service.close();
      }
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('lockFile:null 关闭单实例：同 dataDir 两个实例可同时启动', async () => {
    const dir = makeTempDir('server-no-lock-');
    const first = await startForTest({ dataDir: dir, lockFile: null });
    let second: Started | undefined;
    try {
      second = await startForTest({ dataDir: dir, lockFile: null });
      assert.notEqual(first.service.port, second.service.port);
      assert.equal(existsSync(lockPath(dir)), false);
      assert.equal((await fetch(`${first.service.url}/health`)).status, 200);
      assert.equal((await fetch(`${second.service.url}/health`)).status, 200);
    } finally {
      await first.service.close();
      if (second !== undefined) await second.service.close();
      cleanupTempDir(dir);
    }
  });

  it('联邦只包一层：/api/search 的记忆工具 search 恰好 1 次', async () => {
    const config: AppConfig = { ...BASE_CONFIG, federation: { enabled: true } };
    let toolCalls = 0;
    const tool: FederationTool = {
      id: 'fake',
      async search() {
        toolCalls += 1;
        return [{ toolId: 'fake', entryId: 'viking://mem/1', title: '标题', snippet: '摘要', score: 0.7 }];
      },
    };
    const gateway = makeFakeGateway();
    const started = await startForTest({
      config,
      createGateway: () => gateway,
      createMemoryTools: () => [tool],
    });
    try {
      const res = await fetch(`${started.service.url}/api/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'x' }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as SearchResponse;
      assert.equal(gateway.calls, 1);
      assert.equal(toolCalls, 1, '双重 federation wrapper 会让记忆工具被调用 2 次');
      assert.equal(body.toolRefs?.length, 1);
      assert.deepEqual(body.federation?.tried, ['fake']);
      assert.deepEqual(body.results, KB_RESULTS);
    } finally {
      await closeAndClean(started);
    }
  });

  it('answer 用裸 gateway 构造；未配置 answer 时 /api/answer 返回 503', async () => {
    const bareGateway = makeFakeGateway();
    let seenGateway: GatewayRunner | undefined;
    const started = await startForTest({
      createGateway: () => bareGateway,
      createAnswer: ({ gateway }) => {
        seenGateway = gateway;
        return undefined;
      },
    });
    try {
      assert.equal(seenGateway, bareGateway, 'answer 必须拿到裸 gateway（不是 FederatedGateway）');
      const res = await fetch(`${started.service.url}/api/answer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'q' }),
      });
      assert.equal(res.status, 503);
    } finally {
      await closeAndClean(started);
    }
  });

  it('启动 banner 输出可读且不 boot DSH、不泄漏密钥', async () => {
    const dshHomeBefore = process.env.DSH_HOME;
    const started = await startForTest();
    try {
      const lines = started.info;
      assert.ok(
        lines.some((line) => line.includes(`Synaptex 已启动: ${started.service.url}`)),
        `应打印启动地址: ${lines.join(' | ')}`,
      );
      assert.ok(lines.some((line) => line.includes('OpenViking:')), lines.join(' | '));
      assert.ok(lines.some((line) => line.includes('索引: 未构建')), lines.join(' | '));
      assert.ok(lines.some((line) => line.includes('LLM answer: off')), lines.join(' | '));
      const joined = lines.join('\n');
      assert.equal(/apiKey|LITLLM_API_KEY|authorization/i.test(joined), false, joined);
      // DSH 懒启动：没有 answer 时不得触发 boot（boot 会写 process.env.DSH_HOME）。
      assert.equal(process.env.DSH_HOME, dshHomeBefore);
    } finally {
      await closeAndClean(started);
    }
  });

  it('非回环 host 直接抛 ServiceStartError(EHOST)，不创建锁', async () => {
    const dir = makeTempDir('server-host-');
    try {
      await assert.rejects(
        () => startService({
          config: BASE_CONFIG,
          dataDir: dir,
          host: '0.0.0.0',
          port: 0,
          createGateway: () => makeFakeGateway(),
          createAnswer: () => undefined,
          info: () => {},
          error: () => {},
        }),
        (err: unknown) => {
          assert.ok(err instanceof ServiceStartError, String(err));
          assert.equal(err.code, 'EHOST');
          assert.ok(err.message.includes('回环'), err.message);
          return true;
        },
      );
      assert.equal(existsSync(lockPath(dir)), false);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('默认配置仍是 127.0.0.1:4318（只 bind 回环）', () => {
    assert.equal(BASE_CONFIG.server.host, '127.0.0.1');
    assert.equal(BASE_CONFIG.server.port, 4318);
  });

  it('endpoint：IPv6 回环 URL 加方括号，通配地址归一为 127.0.0.1', () => {
    // 审查 I-1 回归：host='localhost' 实测绑定 ::1，旧实现产生 http://::1:<port> 无法被 fetch/new URL 解析。
    assert.equal(formatServiceUrl('::1', 4318), 'http://[::1]:4318');
    assert.equal(formatServiceUrl('127.0.0.1', 4318), 'http://127.0.0.1:4318');
    assert.equal(formatServiceUrl('::', 4318), 'http://127.0.0.1:4318');
    assert.equal(formatServiceUrl('0.0.0.0', 1), 'http://127.0.0.1:1');
    assert.equal(new URL(formatServiceUrl('::1', 4318)).hostname, '[::1]');
    assert.equal(isLoopbackHost('LOCALHOST'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('192.168.1.2'), false);
  });

  it('close() 不抛：注入的 error logger 抛错也不中断释放链（锁仍删除）', async () => {
    const dir = makeTempDir('server-close-safe-');
    const service = await startService({
      config: BASE_CONFIG,
      dataDir: dir,
      port: 0,
      createGateway: () => makeFakeGateway(),
      createAnswer: () => ({
        async answer() {
          throw new Error('unused');
        },
        dispose() {
          throw new Error('dispose boom');
        },
      }),
      info: () => {},
      // close() 契约是“不抛”：logger 自身抛错不得阻断 index/memoryTools/lock 释放。
      error: () => {
        throw new Error('logger boom');
      },
    });
    try {
      await assert.doesNotReject(() => service.close());
      assert.equal(existsSync(lockPath(dir)), false, '锁必须在 close 后删除');
      assert.equal(service.server.listening, false);
    } finally {
      cleanupTempDir(dir);
    }
  });
});
