/**
 * 优雅退出 helper 的真实行为测试：
 * 首次 SIGINT/SIGTERM → 打印一行 → close() 恰好执行一次 → 移除信号监听 → resolve(0)。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { waitForShutdownSignals } from '../src/service/index.js';

describe('waitForShutdownSignals', () => {
  it('SIGINT：close 只执行一次、返回 0、监听器被移除', async () => {
    const baseline = process.listenerCount('SIGINT');
    let calls = 0;
    const lines: string[] = [];
    const done = waitForShutdownSignals(
      async () => {
        calls += 1;
      },
      { info: (message) => lines.push(message) },
    );
    // 让 once 监听器先注册（同步注册，这里只是显式让出一拍，确保 emit 命中）。
    await new Promise((resolve) => setImmediate(resolve));

    process.emit('SIGINT', 'SIGINT');
    assert.equal(await done, 0);
    assert.equal(calls, 1);
    assert.ok(lines.join('').includes('收到 SIGINT'), lines.join(' | '));
    assert.equal(process.listenerCount('SIGINT'), baseline, '关闭后应移除 SIGINT 监听');

    // 第二次信号不得再次触发 close；临时 no-op 监听器避免依赖「无监听器时的默认动作」。
    const noop = (): void => {};
    process.once('SIGINT', noop);
    process.emit('SIGINT', 'SIGINT');
    process.removeListener('SIGINT', noop);
    assert.equal(calls, 1);
  });

  it('SIGTERM：close 只执行一次、返回 0、监听器被移除', async () => {
    const baseline = process.listenerCount('SIGTERM');
    let calls = 0;
    const lines: string[] = [];
    const done = waitForShutdownSignals(
      async () => {
        calls += 1;
      },
      { info: (message) => lines.push(message) },
    );
    await new Promise((resolve) => setImmediate(resolve));

    process.emit('SIGTERM', 'SIGTERM');
    assert.equal(await done, 0);
    assert.equal(calls, 1);
    assert.ok(lines.join('').includes('收到 SIGTERM'), lines.join(' | '));
    assert.equal(process.listenerCount('SIGTERM'), baseline);
  });

  it('register 触发（HTTP /api/shutdown）：与信号走同一关闭路径、返回 0 且只 close 一次', async () => {
    const sigintBaseline = process.listenerCount('SIGINT');
    const sigtermBaseline = process.listenerCount('SIGTERM');
    let calls = 0;
    let request: ((reason: string) => void) | undefined;
    const lines: string[] = [];
    const done = waitForShutdownSignals(
      async () => {
        calls += 1;
      },
      {
        info: (message) => lines.push(message),
        register: (trigger) => {
          request = trigger;
        },
      },
    );
    assert.equal(typeof request, 'function');
    request?.('HTTP /api/shutdown');
    request?.('HTTP /api/shutdown');
    assert.equal(await done, 0);
    assert.equal(calls, 1);
    assert.ok(lines.join('').includes('收到 HTTP /api/shutdown'), lines.join(' | '));
    assert.equal(process.listenerCount('SIGINT'), sigintBaseline, 'register 触发后也应移除 SIGINT 监听');
    assert.equal(process.listenerCount('SIGTERM'), sigtermBaseline, 'register 触发后也应移除 SIGTERM 监听');
  });
});
