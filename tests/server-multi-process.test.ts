/**
 * T1 独立验证（审查 T-1 缺口）：**真实跨进程**单实例。
 *
 * 现有 `server-lifecycle` 的「第二实例」是同进程调用，命中 `pid === process.pid` 分支；
 * 本用例 spawn 两个 `node dist/src/server/main.js`（同 SYNAPTEX_HOME、同固定端口），
 * 断言第二个进程（存活外部 pid 持有锁）exit 1 且 stderr 可见，第一个实例全程 /health 200、
 * 锁未被改动；finally 里 kill 全部子进程并清理临时目录。
 *
 * 端口获取：先 listen(0) 取真实空闲端口再关闭；若在「关闭探测 server → 子进程 bind」之间被抢，
 * 只在 EADDRINUSE 时重试一次（并在断言消息里保留 stderr）。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { it } from 'node:test';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

const MAIN_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'server', 'main.js');

interface ChildRun {
  child: ChildProcess;
  stdout: string[];
  stderr: string[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function reservePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

function spawnMain(dir: string, port: number): ChildRun {
  const child = spawn(process.execPath, [MAIN_PATH], {
    cwd: WORKSPACE_ROOT,
    env: { ...process.env, SYNAPTEX_HOME: dir, SYNAPTEX_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: string) => stderr.push(chunk));
  return { child, stdout, stderr };
}

async function waitForBanner(run: ChildRun): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (run.stdout.join('').includes('Synaptex 已启动')) return;
    if (run.child.exitCode !== null || run.child.signalCode !== null) {
      throw new Error(
        `子进程提前退出（code=${run.child.exitCode}, signal=${run.child.signalCode}）：\n`
          + `stdout=${run.stdout.join('')}\nstderr=${run.stderr.join('')}`,
      );
    }
    await sleep(50);
  }
  throw new Error(`等待启动 banner 超时：stdout=${run.stdout.join('')}\nstderr=${run.stderr.join('')}`);
}

function waitForExit(run: ChildRun, timeoutMs: number): Promise<number | null> {
  const { child } = run;
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      reject(new Error(`等待子进程退出超时（pid=${child.pid}）：stdout=${run.stdout.join('')}\nstderr=${run.stderr.join('')}`));
    }, timeoutMs);
    const onExit = (code: number | null): void => {
      clearTimeout(timer);
      resolve(code);
    };
    child.once('exit', onExit);
  });
}

async function killAndWait(run: ChildRun): Promise<void> {
  const { child } = run;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  try {
    await waitForExit(run, 15_000);
  } catch {
    child.kill('SIGKILL');
    await waitForExit(run, 15_000).catch(() => undefined);
  }
}

async function fetchHealth(port: number): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      return await fetch(`http://127.0.0.1:${port}/health`);
    } catch (err) {
      lastError = err;
      await sleep(50);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function readLock(dir: string): { pid: number; host: string; port: number; url: string } {
  return JSON.parse(readFileSync(path.join(dir, 'synaptex.lock'), 'utf8')) as {
    pid: number;
    host: string;
    port: number;
    url: string;
  };
}

/** 启动第一个实例；端口探测与 bind 之间被抢（EADDRINUSE）时重试一次。 */
async function startFirst(dir: string): Promise<{ run: ChildRun; port: number }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const port = await reservePort();
    const run = spawnMain(dir, port);
    try {
      await waitForBanner(run);
      return { run, port };
    } catch (err) {
      lastError = err;
      const stderr = run.stderr.join('');
      await killAndWait(run);
      if (attempt === 0 && /EADDRINUSE/.test(stderr)) continue;
      throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

it('跨进程单实例：第二个进程 exit 1 且第一个实例全程 /health 200', async () => {
  const dir = makeTempDir('server-multi-instance-');
  const lockFile = path.join(dir, 'synaptex.lock');
  let first: ChildRun | undefined;
  let second: ChildRun | undefined;
  try {
    const started = await startFirst(dir);
    first = started.run;
    const port = started.port;
    const firstPid = first.child.pid;
    assert.ok(firstPid !== undefined, '第一个子进程应有 pid');

    assert.equal((await fetchHealth(port)).status, 200, '第一个实例应就绪');
    const lockBefore = readLock(dir);
    assert.equal(lockBefore.pid, firstPid, '锁应记录第一个子进程 pid');
    assert.equal(lockBefore.port, port, '锁应记录实际监听端口');

    // 第二个真实 OS 进程：同 SYNAPTEX_HOME、同端口 → 必须在 listen 前被锁拒绝。
    second = spawnMain(dir, port);
    const exitCode = await waitForExit(second, 30_000);
    assert.equal(exitCode, 1, `第二个实例应 exit 1；stderr=${second.stderr.join('')}`);
    const stderr = second.stderr.join('');
    assert.match(stderr, /已在运行/, stderr);
    assert.match(stderr, new RegExp(`pid=${firstPid}`), stderr);
    assert.ok(stderr.includes(lockFile), `错误应含锁文件路径: ${stderr}`);

    // 第二个退出后，第一个仍正常服务，且锁未被删/改。
    assert.equal((await fetchHealth(port)).status, 200, '第二个实例不得影响第一个实例');
    const lockAfter = readLock(dir);
    assert.equal(lockAfter.pid, firstPid);
    assert.equal(lockAfter.port, port);
    assert.equal(lockAfter.url, lockBefore.url);
  } finally {
    if (second !== undefined) await killAndWait(second);
    if (first !== undefined) await killAndWait(first);
    cleanupTempDir(dir);
  }
});
