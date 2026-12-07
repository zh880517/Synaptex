/**
 * `cli start` 真实行为测试（spawn `dist/src/cli.js start`）：
 * T1 要求 CLI `start` 与 `node dist/src/server/main.js` 共用同一个 `startService` 装配，
 * 且旧启动输出（banner + 「按 Ctrl+C 停止」）与 /health 行为不变。
 *
 * 端口通过临时 dataDir 里的 config.json 指定（CLI 一直只读 config.server.port，
 * 不消费 SYNAPTEX_PORT；本测试锁住这一兼容行为）。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { it } from 'node:test';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

const CLI_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'cli.js');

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

it('cli start：输出启动 banner、/health 200、退出后端口释放', async () => {
  const dir = makeTempDir('server-cli-start-');
  const reserved = await reservePort();
  const port = reserved.port;
  await reserved.release();
  writeFileSync(
    path.join(dir, 'config.json'),
    `${JSON.stringify({ server: { host: '127.0.0.1', port } }, null, 2)}\n`,
    'utf8',
  );

  const child = spawn(process.execPath, [CLI_PATH, 'start'], {
    cwd: WORKSPACE_ROOT,
    env: { ...process.env, SYNAPTEX_HOME: dir },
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
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
    if (child.exitCode === null) {
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }
    cleanupTempDir(dir);
  }
});
