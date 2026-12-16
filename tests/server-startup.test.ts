/**
 * T1 独立验证（Lead 派发）：启动失败回滚、close 顺序/端口释放、I-2（dataDir → DSH home）。
 *
 * 断言口径：每条都打真实副作用（锁文件存在性/端口可重绑/注入对象的调用序），
 * 不写仓库外目录；临时目录全部来自 `tests/helpers/tmp.ts`。
 *
 * I-2 说明：`startService` 没有把 `dshHome` 暴露成注入点，运行时无法直接读到
 * 真实 buildAnswerService 收到的第 5 参，因此用三段证据：
 *   1) 单元：`buildAnswerService(..., dshHome)` 确实把 dshHome 传给 fast/deep DshAnswerer；
 *   2) 静态接线锁：`src/service/service.ts` 的默认调用点传 `path.join(dir, 'dsh-home')`；
 *   3) 行为：未设 SYNAPTEX_HOME + 注入 dataDir 启动/关闭，默认数据目录（%APPDATA%\Synaptex）
 *      的 `dsh-home` 不出现、目录 mtime 不变（含 answer 已构造、DSH 懒启动）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { dataDir, defaultConfig } from '../src/config.js';
import { IndexStore } from '../src/index/store.js';
import { buildAnswerService } from '../src/service/assemble.js';
import { ServiceStartError, startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type { GatewayRunner, SearchResponse, SectionStore } from '../src/types.js';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

const BASE_CONFIG = defaultConfig();
const LOCK_NAME = 'synaptex.lock';
const FAKE_KEY_ENV = 'SYNAPTEX_T1_FAKE_KEY';

function lockPath(dir: string): string {
  return path.join(dir, LOCK_NAME);
}

/** 不触网的假网关。 */
function fakeGateway(): GatewayRunner {
  return {
    async search(query: string): Promise<SearchResponse> {
      return { query, results: [], latencyMs: 1, degraded: false };
    },
  };
}

/** 真实 net.Server 重绑指定端口（带重试，等 OS 释放 TIME_WAIT/句柄）。 */
async function assertPortBindable(host: string, port: number): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const server = createNetServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve());
      });
      await new Promise<void>((resolve) => server.close(() => resolve()));
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.fail(`端口 ${host}:${port} 未能释放: ${String(lastError)}`);
}

function withFakeKey<T>(run: () => T): T {
  const previous = process.env[FAKE_KEY_ENV];
  process.env[FAKE_KEY_ENV] = 'sk-fake-local-only';
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env[FAKE_KEY_ENV];
    else process.env[FAKE_KEY_ENV] = previous;
  }
}

async function withFakeKeyAsync<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env[FAKE_KEY_ENV];
  process.env[FAKE_KEY_ENV] = 'sk-fake-local-only';
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env[FAKE_KEY_ENV];
    else process.env[FAKE_KEY_ENV] = previous;
  }
}

describe('启动失败回滚', () => {
  it('createGateway 抛错 → ServiceStartError(ESTART)、锁已回滚、同 dataDir 可再启动', async () => {
    const dir = makeTempDir('server-rollback-gateway-');
    const errors: string[] = [];
    try {
      await assert.rejects(
        () => startService({
          config: BASE_CONFIG,
          dataDir: dir,
          port: 0,
          createGateway: () => {
            throw new Error('gateway boom');
          },
          createAnswer: () => undefined,
          info: () => {},
          error: (line) => errors.push(line),
        }),
        (err: unknown) => {
          assert.ok(err instanceof ServiceStartError, String(err));
          assert.equal(err.code, 'ESTART');
          assert.ok(err.message.includes('gateway boom'), err.message);
          assert.ok(err.message.includes(dir), err.message);
          return true;
        },
      );
      assert.equal(existsSync(lockPath(dir)), false, '回滚必须释放锁');
      // 回滚后同一 dataDir 必须能重新启动（index 句柄/锁都没有残留）。
      const restarted = await startService({
        config: BASE_CONFIG,
        dataDir: dir,
        port: 0,
        createGateway: () => fakeGateway(),
        createAnswer: () => undefined,
        info: () => {},
        error: (line) => errors.push(line),
      });
      try {
        assert.equal((await fetch(`${restarted.url}/health`)).status, 200);
      } finally {
        await restarted.close();
      }
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('createAnswer 抛错 → ServiceStartError(ESTART)、锁已回滚、端口未被占用', async () => {
    const dir = makeTempDir('server-rollback-answer-');
    try {
      await assert.rejects(
        () => startService({
          config: BASE_CONFIG,
          dataDir: dir,
          port: 0,
          createGateway: () => fakeGateway(),
          createAnswer: () => {
            throw new Error('answer boom');
          },
          info: () => {},
          error: () => {},
        }),
        (err: unknown) => {
          assert.ok(err instanceof ServiceStartError, String(err));
          assert.equal(err.code, 'ESTART');
          assert.ok(err.message.includes('answer boom'), err.message);
          return true;
        },
      );
      assert.equal(existsSync(lockPath(dir)), false, '回滚必须释放锁');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('dataDir 指向已存在的文件 → ServiceStartError(ECONFIG) 且不建锁', async () => {
    const parent = makeTempDir('server-bad-datadir-');
    const file = path.join(parent, 'not-a-dir.json');
    writeFileSync(file, '{}\n', 'utf8');
    try {
      await assert.rejects(
        () => startService({
          config: BASE_CONFIG,
          dataDir: file,
          port: 0,
          createGateway: () => fakeGateway(),
          createAnswer: () => undefined,
          info: () => {},
          error: () => {},
        }),
        (err: unknown) => {
          assert.ok(err instanceof ServiceStartError, String(err));
          assert.equal(err.code, 'ECONFIG');
          assert.ok(err.message.includes('无法创建数据目录'), err.message);
          assert.ok(err.message.includes(file), err.message);
          return true;
        },
      );
      assert.equal(existsSync(path.join(path.dirname(file), LOCK_NAME)), false);
    } finally {
      cleanupTempDir(parent);
    }
  });
});

describe('close 顺序与端口释放', () => {
  it('answer.dispose 在 HTTP 关闭之后、锁释放之前执行；并发/重复 close 只 dispose 一次', async () => {
    const dir = makeTempDir('server-close-order-');
    const holder: { service?: ServiceHandle } = {};
    let disposeCalls = 0;
    let observed: { listening: boolean; lockExists: boolean } | undefined;
    try {
      const service = await startService({
        config: BASE_CONFIG,
        dataDir: dir,
        port: 0,
        createGateway: () => fakeGateway(),
        createAnswer: () => ({
          async answer() {
            throw new Error('unused');
          },
          dispose() {
            disposeCalls += 1;
            observed = {
              listening: holder.service?.server.listening ?? true,
              lockExists: existsSync(lockPath(dir)),
            };
          },
        }),
        info: () => {},
        error: () => {},
      });
      holder.service = service;
      await Promise.all([service.close(), service.close()]);
      await service.close();
      assert.equal(disposeCalls, 1, '并发/重复 close 只应 dispose 一次');
      assert.deepEqual(observed, { listening: false, lockExists: true }, '顺序应为 HTTP → answer → … → 锁');
      assert.equal(existsSync(lockPath(dir)), false);
      assert.equal(service.server.listening, false);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('close 后真实 net.Server 可重绑同端口；重复 close 不抛且不复活监听', async () => {
    const dir = makeTempDir('server-port-release-');
    const service = await startService({
      config: BASE_CONFIG,
      dataDir: dir,
      port: 0,
      createGateway: () => fakeGateway(),
      createAnswer: () => undefined,
      info: () => {},
      error: () => {},
    });
    const host = service.host;
    const port = service.port;
    try {
      assert.equal((await fetch(`${service.url}/health`)).status, 200);
      await service.close();
      // 真实 OS 级重绑（不是再起一个 startService）。
      await assertPortBindable(host, port);
      await assert.doesNotReject(() => service.close());
      assert.equal(service.server.listening, false, '重复 close 不得复活监听');
      assert.equal(existsSync(lockPath(dir)), false);
    } finally {
      await service.close();
      cleanupTempDir(dir);
    }
  });
});

describe('I-2 回归：dataDir 必须传给 DSH home', () => {
  it('单元：buildAnswerService 把 dshHome 传给 fast/deep DshAnswerer；缺省不传保持 undefined', () => {
    withFakeKey(() => {
      const config = {
        ...BASE_CONFIG,
        llm: { ...BASE_CONFIG.llm!, apiKeyEnv: FAKE_KEY_ENV },
      };
      // 构造期不调用 sections 的任何方法，空对象即可。
      const sections = {} as unknown as SectionStore;
      const dshHome = path.join('D:', 'fake-data', 'dsh-home');
      const answer = buildAnswerService(config, sections, fakeGateway(), () => {}, dshHome);
      assert.ok(answer, '有 sections + llm + key 时应构造 AnswerService');
      const runtime = answer as unknown as {
        fastAnswerer: { dshHome?: string };
        deepAnswerer: { dshHome?: string };
      };
      assert.equal(runtime.fastAnswerer.dshHome, dshHome);
      assert.equal(runtime.deepAnswerer.dshHome, dshHome);

      const withoutHome = buildAnswerService(config, sections, fakeGateway(), () => {});
      assert.ok(withoutHome);
      const legacy = withoutHome as unknown as { fastAnswerer: { dshHome?: string } };
      assert.equal(legacy.fastAnswerer.dshHome, undefined, '缺省 dshHome 应保持 undefined（内部 CLI 兼容）');
    });
  });

  it('静态接线锁：service.ts 经 assembleComponents 构造，dsh-home 由 T3 运行期参数带到 buildAnswerService', () => {
    // 这是无运行时注入点时的接线锁（不是行为断言）；行为证据见下一条用例与报告。
    // T3（D-3）：默认调用点从 service.ts 移到 assemble.ts 的 assembleComponents（启动/热应用共用一条构造路径），
    // 参数个数放宽，但保留三条等价语义：①service 仍经共享装配器；②answer 仍拿裸 gateway；
    // ③dshHome 仍是 <dataDir>/dsh-home（由 resolveDshLlmOptions 派生，见 llm-settings-profile 用例）。
    const serviceSource = readFileSync(path.join(WORKSPACE_ROOT, 'src', 'service', 'service.ts'), 'utf8');
    assert.match(
      serviceSource,
      /const initial = assembleComponents\(config, deps\)/,
      'service.ts 的启动装配必须走 assembleComponents',
    );
    assert.match(
      serviceSource,
      /build: \(next\) => assembleComponents\(next, deps\)/,
      'service.ts 的热应用 build 必须复用同一条 assembleComponents 构造路径',
    );

    const assembleSource = readFileSync(path.join(WORKSPACE_ROOT, 'src', 'service', 'assemble.ts'), 'utf8');
    assert.match(
      assembleSource,
      /buildAnswerService\(\s*config,\s*deps\.sections,\s*gateway,\s*deps\.error,\s*llmRuntime\.dshHome,\s*llmRuntime,(?:\s*deps\.workspace,?\s*)?\)/,
      'assemble.ts 必须把 <dataDir>/dsh-home（llmRuntime.dshHome）与运行期 LLM 参数传给 buildAnswerService',
    );
    assert.match(
      assembleSource,
      /deps\.createAnswer\(\{ \.\.\.input, gateway \}\)/,
      '注入的 answer 工厂必须拿裸 gateway（联邦只由 HTTP 层包一次）',
    );
  });

  it('未设 SYNAPTEX_HOME 时，注入 dataDir 启动/关闭不碰默认数据目录的 dsh-home', async (t) => {
    if (process.env.SYNAPTEX_HOME !== undefined) {
      t.skip('SYNAPTEX_HOME 已设置：本用例要求未设置才能判定默认数据目录');
      return;
    }
    const defaultHome = dataDir();
    const defaultDshHome = path.join(defaultHome, 'dsh-home');
    const before = {
      dshHomeExists: existsSync(defaultDshHome),
      parentMtimeMs: existsSync(defaultHome) ? statSync(defaultHome).mtimeMs : undefined,
    };

    const dir = makeTempDir('server-dsh-home-');
    const info: string[] = [];
    try {
      // 先建一个空 index.db：openIndex 只在文件存在时返回 IndexStore；
      // 有 sections + llm + key 才会走默认 buildAnswerService（answer on），否则 answer 直接 off。
      const prepared = new IndexStore(path.join(dir, 'index.db'));
      prepared.close();

      await withFakeKeyAsync(async () => {
        const service = await startService({
          config: {
            ...BASE_CONFIG,
            llm: { ...BASE_CONFIG.llm!, apiKeyEnv: FAKE_KEY_ENV },
          },
          dataDir: dir,
          port: 0,
          createGateway: () => fakeGateway(),
          info: (line) => info.push(line),
          error: () => {},
        });
        try {
          // answer 已构造（走的是默认 buildAnswerService 路径），但 DSH 懒启动、不写任何 home。
          assert.ok(
            info.some((line) => line.includes('LLM answer: on')),
            `answer 应启用（默认 buildAnswerService 路径被执行）: ${info.join(' | ')}`,
          );
          assert.equal(existsSync(path.join(dir, 'dsh-home')), false, 'DSH 懒启动：临时 dataDir 也不应有 dsh-home');
          assert.equal(existsSync(defaultDshHome), before.dshHomeExists, '启动不得在默认数据目录创建 dsh-home');
          if (before.parentMtimeMs !== undefined) {
            assert.equal(
              statSync(defaultHome).mtimeMs,
              before.parentMtimeMs,
              `默认数据目录 ${defaultHome} 的 mtime 不应变化（说明未写入）`,
            );
          }
        } finally {
          await service.close();
        }
        // close 也不得触发 DSH boot / 写默认数据目录。
        assert.equal(existsSync(defaultDshHome), before.dshHomeExists, '关闭不得在默认数据目录创建 dsh-home');
        if (before.parentMtimeMs !== undefined) {
          assert.equal(statSync(defaultHome).mtimeMs, before.parentMtimeMs, '关闭不得写默认数据目录');
        }
      });
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('单实例锁错误可见性', () => {
  it('lockFile 指向目录（不可写锁）→ ServiceStartError(ELOCK) 含锁路径，且不破坏该目录', async () => {
    const dir = makeTempDir('server-lock-elock-');
    const conflict = path.join(dir, 'lock-is-a-directory');
    mkdirSync(conflict, { recursive: true });
    try {
      await assert.rejects(
        () => startService({
          config: BASE_CONFIG,
          dataDir: dir,
          port: 0,
          lockFile: conflict,
          createGateway: () => fakeGateway(),
          createAnswer: () => undefined,
          info: () => {},
          error: () => {},
        }),
        (err: unknown) => {
          assert.ok(err instanceof ServiceStartError, String(err));
          assert.equal(err.code, 'ELOCK');
          assert.ok(err.message.includes('无法创建单实例锁'), err.message);
          assert.ok(err.message.includes(conflict), err.message);
          return true;
        },
      );
      assert.equal(existsSync(conflict), true, '失败路径不得删除占位的目录');
    } finally {
      cleanupTempDir(dir);
    }
  });
});
