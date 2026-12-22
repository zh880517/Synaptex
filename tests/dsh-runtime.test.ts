import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DshRuntimeManager } from '../src/answer/dsh-runtime.js';
import type { DshRuntime } from '../src/dsh/boot.js';
import { createCodeGraphDetector } from '../src/workspace/detect.js';
import type { WorkspaceDshInput } from '../src/answer/types.js';
import { DshAnswerer } from '../src/answer/dsh-answerer.js';

test('DSH create 超时后卸载事件监听，迟到的 agent 也只释放一次', async () => {
  let resolve!: (handle: unknown) => void;
  const pending = new Promise<unknown>(done => { resolve = done; });
  let listeners = 0;
  let disposed = 0;
  const runtime = {
    ctx: {
      get: () => ({ create: () => pending }),
      on() { listeners++; return () => { listeners--; }; },
    },
    async dispose() {},
  };
  const answerer = new DshAnswerer({ boot: async () => runtime, useTools: false, timeoutMs: 20 });
  const task = assert.rejects(answerer.answer('q', [{ uri: 'doc', heading: 'h', text: 'x' }]), /create timeout/);
  await delay(50);
  await task;
  assert.equal(listeners, 0);
  resolve({ async dispose() { disposed++; } });
  await delay(0);
  await answerer.dispose();
  assert.equal(disposed, 1);
});

test('DSH 短请求超时不打断同次启动的其他等待者，成功实例复用并只释放一次', async () => {
  let start = 0;
  let stop = 0;
  const runtime = { ctx: {}, async dispose() { stop++; } };
  let ready!: (value: DshRuntime) => void;
  const manager = new DshRuntimeManager(() => {
    start++;
    return new Promise(resolve => { ready = resolve; });
  }, assert.fail);
  const first = manager.get(10);
  const second = manager.get();
  await assert.rejects(first, /boot timeout/);
  ready(runtime);
  assert.equal(await second, runtime);
  assert.equal(await manager.get(), runtime);
  assert.equal(start, 1);
  await Promise.all([manager.dispose(), manager.dispose()]);
  assert.equal(stop, 1);
});

test('DSH dispose 和启动竞态时丢弃迟到实例，不覆盖新实例', async () => {
  let stop = 0;
  let ready!: (value: DshRuntime) => void;
  const first = new Promise<DshRuntime>(resolve => { ready = resolve; });
  const second = { ctx: {}, async dispose() {} };
  let start = 0;
  const manager = new DshRuntimeManager(() => ++start === 1 ? first : Promise.resolve(second), assert.fail);
  const discarded = assert.rejects(manager.get(), /discarded/);
  await manager.dispose();
  assert.equal(await manager.get(), second);
  ready({ ctx: {}, async dispose() { stop++; } });
  await discarded;
  assert.equal(stop, 1);
  assert.equal(await manager.get(), second);
  await manager.dispose();
});

test('DSH 启动异常后仍可重试', async () => {
  const runtime = { ctx: {}, async dispose() {} };
  let calls = 0;
  const manager = new DshRuntimeManager(async () => {
    if (++calls === 1) throw new Error('not ready');
    return runtime;
  }, assert.fail);
  await assert.rejects(manager.get(), /not ready/);
  assert.equal(await manager.get(), runtime);
  await manager.dispose();
});

test('普通 deep 与 Workspace 共用悬挂启动时各自限时，全部超时后新请求可重试', async () => {
  let boots = 0;
  const answerer = new DshAnswerer({
    boot: async () => {
      if (++boots === 1) return new Promise(() => {});
      throw new Error('second attempt');
    },
    gateway: { async search() { throw new Error('unexpected search'); } },
    timeoutMs: 50,
    workspaceTimeoutMs: 20,
  });
  const input = {
    query: 'q', seeds: [], workspace: 'workspace', kbEnabled: false,
    codeGraphAvailable: false, detector: createCodeGraphDetector({ locate: () => undefined }),
  } satisfies WorkspaceDshInput;
  const completed = Promise.all([
    assert.rejects(answerer.answer('q', []), /boot timeout/),
    assert.rejects(answerer.answerWorkspace(input), /boot timeout/),
  ]);
  await completed;
  assert.equal(boots, 1);
  await assert.rejects(answerer.answerWorkspace(input), /second attempt/);
  assert.equal(boots, 2);
});

test('普通 deep 启动和创建 agent 共用一次预算，超时不得进入 followup', async () => {
  let sent = false;
  const answerer = new DshAnswerer({
    timeoutMs: 100,
    gateway: { async search() { throw new Error('unexpected search'); } },
    boot: async () => {
      await delay(65);
      return {
        ctx: {
          get: () => ({ async create() {
            await delay(65);
            return { agent: { followup() { sent = true; }, async whenIdle() {} } };
          } }),
          on: () => () => undefined,
        },
        async dispose() {},
      };
    },
  });
  await assert.rejects(answerer.answer('q', []), /timeout/);
  assert(!sent);
  await answerer.dispose();
});

test('热更新排空超时后，旧请求不得重新启动已释放的 DSH', async () => {
  let boots = 0;
  const answerer = new DshAnswerer({
    boot: async () => { boots++; throw new Error('restarted'); },
    gateway: { async search() { throw new Error('unexpected search'); } },
  });
  await answerer.dispose();
  await assert.rejects(answerer.answer('q', []), /disposed/);
  await assert.rejects(answerer.answerWorkspace({
    query: 'q', seeds: [], workspace: 'workspace', kbEnabled: false,
    codeGraphAvailable: false, detector: createCodeGraphDetector({ locate: () => undefined }),
  }), /disposed/);
  assert.equal(boots, 0);
});

test('DSH 等待回答超时后仍发起一次 dispose，释放挂起不能阻塞请求', async () => {
  let releases = 0;
  const answerer = new DshAnswerer({
    timeoutMs: 20,
    useTools: false,
    boot: async () => ({
      ctx: {
        get: () => ({ async create() {
          return {
            agent: { followup() {}, whenIdle: () => new Promise(() => {}) },
            dispose() { releases++; return new Promise(() => {}); },
          };
        } }),
        on: () => () => undefined,
      },
      async dispose() {},
    }),
  });
  const controller = new AbortController();
  try {
    await assert.rejects(Promise.race([
      answerer.answer('q', [{ uri: 'doc', heading: 'h', text: 'x' }]),
      delay(500, 'stalled', { signal: controller.signal }),
    ]), /answer timeout/);
    assert.equal(releases, 1);
  } finally {
    controller.abort();
    await answerer.dispose();
  }
});
