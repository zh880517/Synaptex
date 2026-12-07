/**
 * 进程入口 `src/server/main.ts` 的行为测试：
 * - `parseServeEnv`：SYNAPTEX_PORT 缺省/合法/非法（1..65535）；
 * - `runServe`：env 非法 → 2（不创建锁）；启动失败（端口被占）→ 1，错误可见、锁已回滚；
 * - import 无副作用；
 * - 真实子进程：`node dist/src/server/main.js` 用 SYNAPTEX_HOME/端口启动 → /health → 退出后端口释放。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as main from '../src/server/main.js';
import { ServeEnvError, parseServeEnv, runServe } from '../src/server/main.js';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

const MAIN_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'server', 'main.js');

interface ReservedPort {
  port: number;
  release: () => Promise<void>;
}

async function reservePort(): Promise<ReservedPort> {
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

async function assertPortBindable(port: number): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const server = createNetServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve());
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.fail(`端口 ${port} 未能释放: ${String(lastError)}`);
}

describe('parseServeEnv', () => {
  it('未设置 SYNAPTEX_PORT → {}', () => {
    assert.deepEqual(parseServeEnv({}), {});
  });

  it('纯空白视为未设置', () => {
    assert.deepEqual(parseServeEnv({ SYNAPTEX_PORT: '  ' }), {});
  });

  it('合法端口 → { port }', () => {
    assert.deepEqual(parseServeEnv({ SYNAPTEX_PORT: '4319' }), { port: 4319 });
    assert.deepEqual(parseServeEnv({ SYNAPTEX_PORT: ' 1 ' }), { port: 1 });
    assert.deepEqual(parseServeEnv({ SYNAPTEX_PORT: '65535' }), { port: 65535 });
  });

  it('非法端口 → 抛 ServeEnvError 且给出 1..65535 文案', () => {
    for (const raw of ['abc', '0', '65536', '-1', '1.5', '4318x']) {
      assert.throws(
        () => parseServeEnv({ SYNAPTEX_PORT: raw }),
        (err: unknown) => {
          assert.ok(err instanceof ServeEnvError, `${raw} 应抛 ServeEnvError，实际: ${String(err)}`);
          assert.ok(err.message.includes('SYNAPTEX_PORT 需为 1..65535 的整数'), err.message);
          assert.ok(err.message.includes(raw), err.message);
          return true;
        },
      );
    }
  });
});

describe('runServe', () => {
  it('env 非法 → 退出码 2，不创建锁/不监听', async () => {
    const dir = makeTempDir('server-main-env-');
    const errors: string[] = [];
    try {
      const code = await runServe({
        env: { SYNAPTEX_HOME: dir, SYNAPTEX_PORT: 'abc' },
        info: () => {},
        error: (message) => errors.push(message),
      });
      assert.equal(code, 2);
      assert.ok(errors.some((line) => line.includes('SYNAPTEX_PORT 需为 1..65535')), errors.join(' | '));
      assert.equal(existsSync(path.join(dir, 'synaptex.lock')), false);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('端口被占用 → 退出码 1，错误含地址与换端口提示，锁已回滚', async () => {
    const reserved = await reservePort();
    const dir = makeTempDir('server-main-busy-');
    const errors: string[] = [];
    try {
      const code = await runServe({
        env: { SYNAPTEX_HOME: dir, SYNAPTEX_PORT: String(reserved.port) },
        info: () => {},
        error: (message) => errors.push(message),
      });
      assert.equal(code, 1);
      const joined = errors.join('\n');
      assert.ok(joined.includes(`http://127.0.0.1:${reserved.port}`), joined);
      assert.ok(joined.includes('SYNAPTEX_PORT'), joined);
      assert.equal(existsSync(path.join(dir, 'synaptex.lock')), false);
    } finally {
      await reserved.release();
      cleanupTempDir(dir);
    }
  });

  it('import 无副作用：模块只导出函数，不自动监听', () => {
    assert.equal(typeof main.runServe, 'function');
    assert.equal(typeof main.parseServeEnv, 'function');
    assert.equal(typeof main.ServeEnvError, 'function');
  });

  it('import 无副作用（真实子进程）：信号监听器不变、不启动服务、不建锁', () => {
    // 审查 T-2：只断言导出是函数不足以证明「import 不自动启动」；
    // 这里在独立进程里 import，并注入 SYNAPTEX_HOME/SYNAPTEX_PORT 让它有可写目录可启动。
    const dir = makeTempDir('server-main-import-');
    try {
      const moduleUrl = pathToFileURL(MAIN_PATH).href;
      const script = [
        "const before = process.listenerCount('SIGINT');",
        `await import(${JSON.stringify(moduleUrl)});`,
        "console.log(JSON.stringify({ before, after: process.listenerCount('SIGINT') }));",
      ].join('\n');
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: WORKSPACE_ROOT,
        env: { ...process.env, SYNAPTEX_HOME: dir, SYNAPTEX_PORT: '4318' },
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(result.signal, null, `import 不得挂起/被超时杀掉: stderr=${result.stderr}`);
      assert.equal(result.status, 0, `import 应正常退出: stderr=${result.stderr}`);
      const lastLine = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '{}';
      const counts = JSON.parse(lastLine) as { before: number; after: number };
      assert.equal(counts.after, counts.before, 'import 不得新增 SIGINT 监听器');
      assert.equal(result.stdout.includes('Synaptex 已启动'), false, 'import 不得自动启动服务');
      assert.equal(existsSync(path.join(dir, 'synaptex.lock')), false, 'import 不得创建单实例锁');
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('直接运行 dist 入口', () => {
  it('node dist/src/server/main.js 启动 → /health 200 → 退出后端口释放', async () => {
    const dir = makeTempDir('server-main-spawn-');
    const reserved = await reservePort();
    const port = reserved.port;
    // 先释放探测用的 net server，子进程才能绑定该端口。
    await reserved.release();
    const child = spawn(process.execPath, [MAIN_PATH], {
      cwd: WORKSPACE_ROOT,
      env: { ...process.env, SYNAPTEX_HOME: dir, SYNAPTEX_PORT: String(port) },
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
        () => stdout.join('').includes('Synaptex 已启动'),
        20_000,
        () => `stdout=${stdout.join('')}\nstderr=${stderr.join('')}`,
      );
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(res.status, 200);
      assert.ok(stdout.join('').includes('按 Ctrl+C 停止'), stdout.join(''));
      assert.ok(existsSync(path.join(dir, 'synaptex.lock')), '锁文件应位于 SYNAPTEX_HOME');

      child.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
      const exitCode = await new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      if (process.platform !== 'win32') {
        assert.equal(exitCode, 0, `SIGTERM 应优雅退出（码 0）：stderr=${stderr.join('')}`);
      }
      await assertPortBindable(port);
    } finally {
      if (child.exitCode === null && !child.killed) child.kill();
      cleanupTempDir(dir);
    }
  });
});
