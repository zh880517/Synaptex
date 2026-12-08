/**
 * 服务入口真实行为测试（spawn `dist/src/server/main.js`）：
 * T7 起用户 CLI 下线，服务入口收敛为 `src/server/main.ts`（`npm run serve` / 托盘宿主）。
 * 本用例锁住：启动 banner、`/health` 200、「按 Ctrl+C 停止」提示、退出后端口释放。
 *
 * 端口通过临时 dataDir 里的 config.json 指定（服务入口只读 `config.server.port`，
 * 不消费 `SYNAPTEX_PORT`；本测试**显式剔除**该 env 以锁住这一兼容行为）。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { it } from 'node:test';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

const MAIN_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'server', 'main.js');

async function reservePort(): Promise<{ port: number; release: () => Promise<void> }> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    release: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * 等子进程退出。
 * 注意：被信号杀死的子进程 `exitCode` 仍为 `null`（只有 `signalCode` 有值），
 * 只判 `exitCode` 会漏判「已退出」，随后 `once('exit')` 永久挂起。
 */
function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => child.once('exit', () => resolve()));
}

/** 断言端口可被重新绑定（服务退出后无残留监听）；Windows 上允许短暂重试。 */
function rebindPort(port: number, attempts = 10): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let remaining = attempts;
    const tryBind = (): void => {
      const server = createNetServer();
      server.once('error', (err: NodeJS.ErrnoException) => {
        remaining -= 1;
        if (remaining > 0 && err.code === 'EADDRINUSE') {
          setTimeout(tryBind, 100);
          return;
        }
        reject(err);
      });
      server.listen(port, '127.0.0.1', () => {
        server.close(() => resolve());
      });
    };
    tryBind();
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  detail: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`等待超时：${detail()}`);
}

it('服务入口：输出启动 banner、/health 200、退出后端口释放', async () => {
  const dir = makeTempDir('server-entry-');
  const reserved = await reservePort();
  const port = reserved.port;
  await reserved.release();
  writeFileSync(
    path.join(dir, 'config.json'),
    `${JSON.stringify({ server: { host: '127.0.0.1', port } }, null, 2)}\n`,
    'utf8',
  );

  // 显式剔除 SYNAPTEX_PORT：证明「没设该 env 时读 config.server.port」仍成立。
  const { SYNAPTEX_PORT: _omittedPort, ...envWithoutPort } = process.env;
  const child = spawn(process.execPath, [MAIN_PATH], {
    cwd: WORKSPACE_ROOT,
    env: { ...envWithoutPort, SYNAPTEX_HOME: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => stdout.push(chunk));
  child.stderr.on('data', (chunk: string) => stderr.push(chunk));
  try {
    await waitForCondition(
      () => stdout.join('').includes('按 Ctrl+C 停止'),
      20_000,
      () => `stdout=${stdout.join('')}\nstderr=${stderr.join('')}`,
    );
    const joined = stdout.join('');
    assert.ok(joined.includes(`Synaptex 已启动: http://127.0.0.1:${port}`), joined);
    assert.ok(joined.includes('OpenViking:'), joined);
    assert.ok(joined.includes('索引: 未构建'), joined);
    assert.ok(joined.includes('LLM answer: off'), joined);

    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'ok');

    // 端口释放：进程退出后同一端口应能立即重新绑定（无残留监听/未决句柄）。
    child.kill();
    await waitForExit(child);
    await rebindPort(port);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await waitForExit(child);
    cleanupTempDir(dir);
  }
});
