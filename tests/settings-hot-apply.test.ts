/**
 * 热应用事务引擎（与业务无关）测试：顺序、失败语义、超时、迟到句柄释放、并发串行、state()。
 * 纯内存 + 假定时器，不碰磁盘。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HotApplyError, createHotApply, createSlot } from '../src/settings/index.js';
import type { HotApplyComponents, HotApplyHooks } from '../src/settings/index.js';
import { fakeTimers, tick } from './helpers/settings-fs.js';

interface Handle {
  id: string;
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('apply：顺序严格为 build → beforeSwap → swap → dispose(old)', async () => {
  const calls: string[] = [];
  const slot = createSlot<Handle>({ id: 'v1' });
  const hot = createHotApply<Handle>(slot, {
    dispose: async (previous) => {
      calls.push(`dispose:${previous.id}`);
    },
  });
  const outcome = await hot.apply(
    async () => {
      calls.push('build');
      return { id: 'v2' };
    },
    {
      beforeSwap: async (next) => {
        calls.push(`beforeSwap:${next.id}`);
      },
    },
  );
  assert.deepEqual(calls, ['build', 'beforeSwap:v2', 'dispose:v1']);
  assert.equal(slot.current().id, 'v2');
  assert.deepEqual(outcome.handles, { id: 'v2' });
  assert.equal(outcome.disposeTimedOut, false);
});

test('apply：build 失败 → 不 beforeSwap/swap/dispose，current 仍旧、错误码 EBUILD', async () => {
  const calls: string[] = [];
  const slot = createSlot<Handle>({ id: 'v1' });
  const hot = createHotApply<Handle>(slot, {
    dispose: async () => {
      calls.push('dispose');
    },
  });
  await assert.rejects(
    hot.apply(async () => {
      calls.push('build');
      throw new Error('build boom');
    }, {
      beforeSwap: () => {
        calls.push('beforeSwap');
      },
    }),
    (err: unknown) => {
      assert.equal(err instanceof HotApplyError, true);
      assert.equal((err as HotApplyError).code, 'EBUILD');
      assert.equal((err as HotApplyError).phase, 'build');
      assert.match((err as Error).message, /build boom/);
      return true;
    },
  );
  assert.deepEqual(calls, ['build'], '失败后不得有其它阶段调用');
  assert.equal(slot.current().id, 'v1');
});

test('apply：beforeSwap 失败 → 不 swap、dispose(next)、onRollback 收到 next 与原因、原错误上抛', async () => {
  const disposed: string[] = [];
  const rolledBack: string[] = [];
  const swapped: string[] = [];
  const cause = new Error('disk full');
  const slot: HotApplyComponents<Handle> = {
    current: () => ({ id: 'v1' }),
    swap: (next) => {
      swapped.push(next.id);
    },
  };
  const hot = createHotApply<Handle>(slot, {
    dispose: async (previous) => {
      disposed.push(previous.id);
    },
  });
  const hooks: HotApplyHooks<Handle> = {
    beforeSwap: () => {
      throw cause;
    },
    onRollback: (next, rollbackCause) => {
      assert.equal(rollbackCause, cause, 'onRollback 应收到同一原因');
      rolledBack.push(next.id);
    },
  };
  await assert.rejects(hot.apply(async () => ({ id: 'v2' }), hooks), (err: unknown) => err === cause);
  assert.deepEqual(swapped, [], 'beforeSwap 失败不得 swap');
  assert.deepEqual(disposed, ['v2'], '必须丢弃新件');
  assert.deepEqual(rolledBack, ['v2']);
});

test('apply：swap 抛错 → 尝试回切旧件、dispose(next)、onRollback、抛 EAPPLY', async () => {
  let current: Handle = { id: 'v1' };
  const swapCalls: string[] = [];
  const disposed: string[] = [];
  const rolledBack: string[] = [];
  const slot: HotApplyComponents<Handle> = {
    current: () => current,
    swap: (next) => {
      swapCalls.push(next.id);
      if (next.id === 'v2') throw new Error('swap boom');
      current = next;
    },
  };
  const hot = createHotApply<Handle>(slot, {
    dispose: async (previous) => {
      disposed.push(previous.id);
    },
  });
  await assert.rejects(
    hot.apply(async () => ({ id: 'v2' }), {
      onRollback: (next) => {
        rolledBack.push(next.id);
      },
    }),
    (err: unknown) => {
      assert.equal(err instanceof HotApplyError, true);
      assert.equal((err as HotApplyError).code, 'EAPPLY');
      assert.equal((err as HotApplyError).phase, 'swap');
      return true;
    },
  );
  assert.deepEqual(swapCalls, ['v2', 'v1'], '失败后应尝试回切旧件');
  assert.deepEqual(disposed, ['v2']);
  assert.deepEqual(rolledBack, ['v2']);
  assert.equal(current.id, 'v1');
});

test('apply：build 超时 → EBUILD_TIMEOUT，且迟到的 build 结果被 dispose', async () => {
  const timers = fakeTimers();
  const disposed: string[] = [];
  const slot = createSlot<Handle>({ id: 'v1' });
  const hot = createHotApply<Handle>(slot, {
    dispose: async (previous) => {
      disposed.push(previous.id);
    },
    buildTimeoutMs: 1_000,
    timers,
  });
  const late = deferred<Handle>();
  const pending = hot.apply(() => late.promise);
  await tick();
  timers.fire();
  await assert.rejects(pending, (err: unknown) => {
    assert.equal(err instanceof HotApplyError, true);
    assert.equal((err as HotApplyError).code, 'EBUILD_TIMEOUT');
    assert.equal((err as HotApplyError).phase, 'build');
    return true;
  });
  assert.equal(slot.current().id, 'v1', '超时不得切换');
  late.resolve({ id: 'late' });
  await tick();
  await tick();
  assert.deepEqual(disposed, ['late'], '迟到的 build 结果必须释放，避免泄漏');
});

test('apply：drain 超时 → disposeTimedOut=true、apply 成功、current 是新件、日志 1 行', async () => {
  const timers = fakeTimers();
  const logs: string[] = [];
  const slot = createSlot<Handle>({ id: 'v1' });
  const hot = createHotApply<Handle>(slot, {
    dispose: () => new Promise<void>(() => undefined),
    drainTimeoutMs: 5,
    timers,
    log: (line) => logs.push(line),
  });
  const pending = hot.apply(async () => ({ id: 'v2' }));
  await tick();
  timers.fire();
  const outcome = await pending;
  assert.equal(outcome.disposeTimedOut, true);
  assert.equal(slot.current().id, 'v2');
  assert.equal(logs.filter((line) => line.includes('超时')).length, 1);
});

test('apply：dispose 抛错 → 记录 disposeError、不抛出、新件仍生效', async () => {
  const errors: string[] = [];
  const slot = createSlot<Handle>({ id: 'v1' });
  const hot = createHotApply<Handle>(slot, {
    dispose: async () => {
      throw new Error('dispose boom');
    },
    error: (line) => errors.push(line),
  });
  const outcome = await hot.apply(async () => ({ id: 'v2' }));
  assert.match(outcome.disposeError ?? '', /dispose boom/);
  assert.equal(slot.current().id, 'v2');
  assert.equal(errors.length, 1);
});

test('apply：并发调用按 FIFO 串行，最终 current 是第二个；运行中 queued ≥ 1', async () => {
  const buildOrder: string[] = [];
  const slot = createSlot<Handle>({ id: 'v1' });
  const first = deferred<Handle>();
  const hot = createHotApply<Handle>(slot, {
    dispose: async () => undefined,
  });
  const firstApply = hot.apply(() => {
    buildOrder.push('first');
    return first.promise;
  });
  const secondApply = hot.apply(async () => {
    buildOrder.push('second');
    return { id: 'v3' };
  });
  await tick();
  const stateWhileRunning = hot.state();
  assert.equal(stateWhileRunning.running, true);
  assert.equal(stateWhileRunning.queued >= 1, true, `queued 应 ≥1，实际 ${stateWhileRunning.queued}`);
  assert.deepEqual(buildOrder, ['first'], '第二个 build 必须等第一个完成');
  first.resolve({ id: 'v2' });
  const [firstOutcome, secondOutcome] = await Promise.all([firstApply, secondApply]);
  assert.deepEqual(buildOrder, ['first', 'second']);
  assert.equal(firstOutcome.handles.id, 'v2');
  assert.equal(secondOutcome.handles.id, 'v3');
  assert.equal(slot.current().id, 'v3');
  assert.deepEqual(hot.state(), { running: false, queued: 0 });
});

test('state()：空闲 {running:false,queued:0}；串行失败后仍可继续 apply', async () => {
  const slot = createSlot<Handle>({ id: 'v1' });
  const hot = createHotApply<Handle>(slot, { dispose: async () => undefined });
  assert.deepEqual(hot.state(), { running: false, queued: 0 });
  await assert.rejects(hot.apply(async () => {
    throw new Error('first fails');
  }));
  assert.deepEqual(hot.state(), { running: false, queued: 0 });
  const outcome = await hot.apply(async () => ({ id: 'v2' }));
  assert.equal(outcome.handles.id, 'v2');
  assert.equal(slot.current().id, 'v2');
});
