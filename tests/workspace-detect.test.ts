/**
 * T4 · CodeGraph 检测/缓存/sync/CLI 定位（plan.md §3.4 / 测试清单 T4）。
 * 全部离线：run/exists/env/now 均可注入，不启动真实 CodeGraph 进程。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createCodeGraphDetector,
  DEFAULT_STATUS_TIMEOUT_MS,
  isCodeGraphIndexStale,
  locateCodeGraphCli,
  parseCodeGraphStatus,
  type CodeGraphCommand,
  type CommandResult,
  type CommandRunner,
} from '../src/workspace/detect.js';

const WS = '/ws/proj';

function status(overrides: {
  initialized?: unknown;
  version?: unknown;
  added?: number;
  modified?: number;
  removed?: number;
  reindexRecommended?: unknown;
  state?: unknown;
} = {}): string {
  return JSON.stringify({
    initialized: overrides.initialized === undefined ? true : overrides.initialized,
    version: overrides.version === undefined ? '1.6.7' : overrides.version,
    pendingChanges: {
      added: overrides.added ?? 0,
      modified: overrides.modified ?? 0,
      removed: overrides.removed ?? 0,
    },
    index: {
      reindexRecommended: overrides.reindexRecommended ?? false,
      ...(overrides.state === undefined ? { state: 'complete' } : { state: overrides.state }),
    },
  });
}

function ok(stdout: string): CommandResult {
  return { stdout, stderr: '', exitCode: 0, timedOut: false };
}

interface Call {
  command: string;
  args: readonly string[];
  options: { timeoutMs: number; cwd?: string };
}

function recording(handler: (call: Call, index: number) => CommandResult | Promise<CommandResult>): {
  run: CommandRunner;
  calls: Call[];
} {
  const calls: Call[] = [];
  const run: CommandRunner = async (command, args, options) => {
    const call: Call = { command, args: [...args], options };
    calls.push(call);
    return await handler(call, calls.length - 1);
  };
  return { run, calls };
}

const FAKE_CLI: CodeGraphCommand = { command: 'codegraph', args: [] };

describe('T4 CodeGraph 检测：status/sync/缓存', () => {
  it('大型项目可覆盖 CLI 检测时限，保留问答预算上限，异常值沿用默认', async () => {
    for (const [value, expected] of [['20000', 20000], ['30001', DEFAULT_STATUS_TIMEOUT_MS], ['0', DEFAULT_STATUS_TIMEOUT_MS], ['bad', DEFAULT_STATUS_TIMEOUT_MS]] as const) {
      const { run, calls } = recording(() => ok(status()));
      const detector = createCodeGraphDetector({ env: { SYNAPTEX_CODEGRAPH_STATUS_TIMEOUT_MS: value },
        locate: () => FAKE_CLI, run });
      await detector.ensureFresh(WS);
      assert.equal(calls[0]?.options.timeoutMs, expected);
      await detector.ensureFresh(WS, 2000);
      assert.ok(calls[1]!.options.timeoutMs <= 2000);
    }
  });
  it('CLI 不存在 → 不可用且不缓存、不调用 runner', async () => {
    const { run, calls } = recording(() => ok(status()));
    const detector = createCodeGraphDetector({
      env: { PATH: '' },
      platform: 'linux',
      exists: () => false,
      run,
    });
    const first = await detector.detect(WS);
    assert.equal(first.available, false);
    assert.match(String(first.lastError), /CLI/i);
    assert.equal(calls.length, 0, 'CLI 不存在不应启动子进程');
    assert.equal(detector.getCached(WS), undefined);
    const second = await detector.ensureFresh(WS);
    assert.equal(second.available, false);
    assert.equal(calls.length, 0);
  });

  it('可用：字段 cliVersion/indexState/checkedAt，status 15s 超时，不调用 sync/init', async () => {
    let now = 1000;
    const { run, calls } = recording(() => ok(status()));
    const detector = createCodeGraphDetector({
      platform: 'linux',
      locate: () => FAKE_CLI,
      run,
      now: () => now,
    });
    const result = await detector.detect(WS);
    assert.equal(result.available, true);
    assert.equal(result.cliVersion, '1.6.7');
    assert.equal(result.indexState, 'complete');
    assert.equal(result.checkedAt, 1000);
    assert.equal(result.lastError, undefined);
    assert.deepEqual(calls.map((call) => call.args), [['status', '--json', WS]]);
    assert.equal(calls[0]?.options.timeoutMs, 15_000);
    assert.equal(calls.some((call) => call.args.some((arg) => arg === 'init')), false, '永不调用 init');
    now = 2000;
    const cached = detector.getCached(WS);
    assert.equal(cached?.available, true);
    assert.equal(cached?.checkedAt, 1000);
  });

  it('过期判定三条件各一：pendingChanges / reindexRecommended / index.state', async () => {
    const staleCases: Array<NonNullable<Parameters<typeof status>[0]>> = [
      { added: 1 },
      { modified: 2 },
      { removed: 1 },
      { reindexRecommended: true },
      { state: 'stale' },
      { state: '' },
    ];
    for (const item of staleCases) {
      assert.equal(
        isCodeGraphIndexStale(parseCodeGraphStatus(status(item)) ?? {}),
        true,
        JSON.stringify(item),
      );
    }
    assert.equal(isCodeGraphIndexStale(parseCodeGraphStatus(status()) ?? {}), false);
    assert.equal(isCodeGraphIndexStale({ index: {} }), false, 'state 缺失不算过期');
    assert.equal(
      isCodeGraphIndexStale(parseCodeGraphStatus('{"initialized":true,"pendingChanges":{"added":1}}') ?? {}),
      true,
    );
  });

  it('D1：index.state 为空串（存在且 !== complete）→ detect 触发 sync（20s 超时）', async () => {
    const { run, calls } = recording((_call, index) => (index === 0 ? ok(status({ state: '' })) : ok('synced')));
    const detector = createCodeGraphDetector({ platform: 'linux', locate: () => FAKE_CLI, run });
    const result = await detector.detect(WS);
    assert.equal(result.available, true);
    assert.equal(calls.length, 2, 'state 空串必须走 sync');
    assert.deepEqual(calls[0]?.args, ['status', '--json', WS]);
    assert.deepEqual(calls[1]?.args, ['sync', WS]);
    assert.equal(calls[1]?.options.timeoutMs, 20_000);
  });

  it('过期 + sync 成功 → 可用；sync 参数与 20s 超时正确', async () => {
    const { run, calls } = recording((_call, index) => (index === 0 ? ok(status({ added: 2 })) : ok('synced')));
    const detector = createCodeGraphDetector({ platform: 'linux', locate: () => FAKE_CLI, run });
    const result = await detector.detect(WS);
    assert.equal(result.available, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0]?.args, ['status', '--json', WS]);
    assert.deepEqual(calls[1]?.args, ['sync', WS]);
    assert.equal(calls[1]?.options.timeoutMs, 20_000);
    assert.equal(calls.some((call) => call.args.includes('init')), false);
  });

  it('过期 + sync 失败 → 不可用、清缓存、lastError', async () => {
    const { run } = recording((_call, index) => (index === 0
      ? ok(status({ reindexRecommended: true }))
      : { stdout: '', stderr: 'sync broken', exitCode: 1, timedOut: false }));
    const detector = createCodeGraphDetector({ platform: 'linux', locate: () => FAKE_CLI, run });
    const result = await detector.detect(WS);
    assert.equal(result.available, false);
    assert.match(String(result.lastError), /sync/i);
    assert.equal(detector.getCached(WS), undefined);
  });

  it('过期 + sync 超时 → 不可用、清缓存', async () => {
    const { run, calls } = recording((_call, index) => (index === 0
      ? ok(status({ state: 'in_progress' }))
      : { stdout: '', stderr: '', exitCode: null, timedOut: true }));
    const detector = createCodeGraphDetector({ platform: 'linux', locate: () => FAKE_CLI, run });
    const result = await detector.detect(WS);
    assert.equal(result.available, false);
    assert.match(String(result.lastError), /sync/i);
    assert.equal(calls[1]?.options.timeoutMs, 20_000);
    assert.equal(detector.getCached(WS), undefined);
  });

  it('checkStatus 只读取过期状态，不主动 sync 并保留已有索引可用性', async () => {
    const { run, calls } = recording(() => ok(status({ state: 'stale', modified: 2 })));
    const detector = createCodeGraphDetector({ platform: 'linux', locate: () => FAKE_CLI, run });
    const result = await detector.checkStatus(WS);
    assert.equal(result.available, true);
    assert.equal(result.indexState, 'stale');
    assert.deepEqual(calls.map((call) => call.args), [['status', '--json', WS]]);
    assert.equal(calls.some((call) => call.args[0] === 'sync'), false);
  });

  it('status 未初始化 / 坏 JSON / 非零 / 超时 → 不可用（不缓存）', async () => {
    const cases: Array<() => CommandResult> = [
      () => ok(status({ initialized: false })),
      () => ok('not json'),
      () => ({ stdout: '', stderr: 'boom', exitCode: 2, timedOut: false }),
      () => ({ stdout: '', stderr: '', exitCode: null, timedOut: true }),
    ];
    for (const produce of cases) {
      const { run, calls } = recording(() => produce());
      const detector = createCodeGraphDetector({ platform: 'linux', locate: () => FAKE_CLI, run });
      const result = await detector.detect(WS);
      assert.equal(result.available, false);
      assert.ok(typeof result.lastError === 'string' && result.lastError.length > 0);
      assert.equal(detector.getCached(WS), undefined);
      await detector.detect(WS);
      assert.equal(calls.length, 2, '不可用结果不缓存：再次 detect 仍重测');
    }
  });

  it('负向不缓存：两次 detect 各跑一次 status；正向缓存后 ensureFresh 只跑 status（含 sync 时单飞）', async () => {
    const negative = recording(() => ok(status({ initialized: false })));
    const d1 = createCodeGraphDetector({ platform: 'linux', locate: () => FAKE_CLI, run: negative.run });
    await d1.detect(WS);
    await d1.detect(WS);
    assert.equal(negative.calls.length, 2);

    const positive = recording(() => ok(status()));
    const d2 = createCodeGraphDetector({ platform: 'linux', locate: () => FAKE_CLI, run: positive.run });
    await d2.detect(WS);
    assert.equal(positive.calls.length, 1);
    await d2.ensureFresh(WS);
    assert.equal(positive.calls.length, 2, 'ensureFresh 对已缓存工作区只做一次 status 新鲜度检查');
    assert.equal(positive.calls[1]?.args[0], 'status');
  });

  it('缓存后 status 失败/未初始化 → 清除可用标记（getCached undefined）', async () => {
    for (const second of [ok(status({ initialized: false })), { stdout: '', stderr: 'down', exitCode: 1, timedOut: false }]) {
      let call = 0;
      const { run } = recording(() => (call++ === 0 ? ok(status()) : second));
      const detector = createCodeGraphDetector({ platform: 'linux', locate: () => FAKE_CLI, run });
      assert.equal((await detector.detect(WS)).available, true);
      assert.ok(detector.getCached(WS));
      const fresh = await detector.ensureFresh(WS);
      assert.equal(fresh.available, false);
      assert.equal(detector.getCached(WS), undefined);
    }
    const invalidate = createCodeGraphDetector({
      platform: 'linux',
      locate: () => FAKE_CLI,
      run: recording(() => ok(status())).run,
    });
    await invalidate.detect(WS);
    invalidate.invalidate(WS, 'tool failed');
    assert.equal(invalidate.getCached(WS), undefined);
  });

  it('并发首次检测合并 + 并发 ensureFresh 单飞（runner 只调用一次）', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { run, calls } = recording(async () => {
      await gate;
      return ok(status());
    });
    const detector = createCodeGraphDetector({ platform: 'linux', locate: () => FAKE_CLI, run });
    const promises = [detector.detect(WS), detector.detect(WS), detector.ensureFresh(WS)];
    await new Promise((resolve) => setTimeout(resolve, 5));
    release?.();
    const results = await Promise.all(promises);
    assert.equal(results.every((item) => item.available), true);
    assert.equal(calls.length, 1, '并发检测必须合并为一次');
  });

  it('status 超时本地兜底（自定义小超时，不等待 5s）', async () => {
    const { run } = recording(() => new Promise<CommandResult>(() => undefined));
    const detector = createCodeGraphDetector({
      platform: 'linux',
      locate: () => FAKE_CLI,
      run,
      statusTimeoutMs: 20,
    });
    const started = Date.now();
    const result = await detector.detect(WS);
    assert.equal(result.available, false);
    assert.match(String(result.lastError), /timeout/i);
    assert.ok(Date.now() - started < 1000);
  });

  it('parseCodeGraphStatus：容忍 JSON 前后噪声，坏输出返回 undefined', () => {
    const noisy = `warning {x}\n${status()}\ntrailing`;
    assert.equal(parseCodeGraphStatus(noisy)?.initialized, true);
    assert.equal(parseCodeGraphStatus('['), undefined);
    assert.equal(parseCodeGraphStatus('not json'), undefined);
  });
});

describe('T4 CodeGraph CLI 定位（平台可注入）', () => {
  it('非 Windows：PATH 中 codegraph 直接执行', () => {
    const located = locateCodeGraphCli({
      platform: 'linux',
      env: { PATH: '/usr/bin:/opt/bin' },
      exists: (file) => file === '/opt/bin/codegraph',
    });
    assert.deepEqual(located, { command: '/opt/bin/codegraph', args: [] });
  });

  it('SYNAPTEX_CODEGRAPH_PATH 优先：.js 用 node 启动，否则直接执行', () => {
    const js = locateCodeGraphCli({
      platform: 'linux',
      env: { PATH: '/opt/bin', SYNAPTEX_CODEGRAPH_PATH: '/custom/cg.js' },
      exists: () => true,
    });
    assert.equal(js?.command, process.execPath);
    assert.deepEqual(js?.args, ['/custom/cg.js']);
    const bin = locateCodeGraphCli({
      platform: 'linux',
      env: { PATH: '/opt/bin', SYNAPTEX_CODEGRAPH_PATH: '/custom/cg' },
      exists: () => true,
    });
    assert.deepEqual(bin, { command: '/custom/cg', args: [] });
  });

  it('Windows 平台包布局（nested）：node.exe + lib/dist/bin/codegraph.js，且不经 cmd.exe', () => {
    const root = 'C:\\Users\\u\\AppData\\Roaming\\npm';
    const appData = 'C:\\Users\\u\\AppData\\Roaming';
    const nodeExe = `${root}\\node_modules\\@colbymchenry\\codegraph\\node_modules\\@colbymchenry\\codegraph-win32-x64\\node.exe`;
    const entry = `${root}\\node_modules\\@colbymchenry\\codegraph\\node_modules\\@colbymchenry\\codegraph-win32-x64\\lib\\dist\\bin\\codegraph.js`;
    const existing = new Set([nodeExe, entry]);
    const located = locateCodeGraphCli({
      platform: 'win32',
      arch: 'x64',
      env: { PATH: '', APPDATA: appData },
      exists: (file) => existing.has(file),
    });
    assert.deepEqual(located, { command: nodeExe, args: [entry] });
    assert.equal(located?.command.toLowerCase().endsWith('cmd.exe'), false);
    assert.equal(located?.args.some((arg) => arg.toLowerCase().includes('cmd.exe')), false);
  });

  it('Windows hoisted 平台包布局同样可定位', () => {
    const root = 'C:\\npm';
    const nodeExe = `${root}\\node_modules\\@colbymchenry\\codegraph-win32-x64\\node.exe`;
    const entry = `${root}\\node_modules\\@colbymchenry\\codegraph-win32-x64\\lib\\dist\\bin\\codegraph.js`;
    const existing = new Set([`${root}\\codegraph.cmd`, nodeExe, entry]);
    const located = locateCodeGraphCli({
      platform: 'win32',
      arch: 'x64',
      env: { PATH: root },
      exists: (file) => existing.has(file),
    });
    assert.deepEqual(located, { command: nodeExe, args: [entry] });
  });

  it('Windows 缺平台包时回退 node + npm-shim.js（nv-shim），不经 cmd.exe', () => {
    const root = 'C:\\npm';
    const shim = `${root}\\node_modules\\@colbymchenry\\codegraph\\npm-shim.js`;
    const existing = new Set([`${root}\\codegraph.cmd`, shim]);
    const located = locateCodeGraphCli({
      platform: 'win32',
      arch: 'x64',
      env: { PATH: root },
      exists: (file) => existing.has(file),
    });
    assert.equal(located?.command, process.execPath);
    assert.deepEqual(located?.args, [shim]);
    assert.equal(located?.command.toLowerCase().endsWith('cmd.exe'), false);
  });

  it('Windows 平台主包 lib/dist/bin/codegraph.js 布局（task 描述）也可定位', () => {
    const root = 'C:\\npm';
    const entry = `${root}\\node_modules\\@colbymchenry\\codegraph\\lib\\dist\\bin\\codegraph.js`;
    const existing = new Set([`${root}\\codegraph.cmd`, entry]);
    const located = locateCodeGraphCli({
      platform: 'win32',
      arch: 'x64',
      env: { PATH: root },
      exists: (file) => existing.has(file),
    });
    assert.equal(located?.command, process.execPath);
    assert.deepEqual(located?.args, [entry]);
  });
});
