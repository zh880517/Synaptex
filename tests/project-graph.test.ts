import assert from 'node:assert/strict';
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCodeGraphDetector, type CommandResult, type CommandRunner } from '../src/workspace/detect.js';
import { ProjectGraph } from '../src/workspace/project-graph.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

function project(t: TestContext) {
  const root = makeTempDir('project graph-');
  t.after(() => cleanupTempDir(root));
  return root;
}

const locate = () => ({ command: 'node', args: ['codegraph.js'] });
const ok = (status: object): CommandResult => ({ exitCode: 0, stdout: JSON.stringify(status), stderr: '', timedOut: false });

test('概览和重复启用已初始化项目都只检查状态，不自动 sync 或 init', async t => {
  const root = project(t);
  const calls: (readonly string[])[] = [];
  const graph = new ProjectGraph(locate, async (_, args) => {
    calls.push(args);
    return ok({ initialized: true, projectPath: root, pendingChanges: { added: 1 } });
  });
  assert.match((await graph.status(root)).message, /待同步/);
  assert.equal((await graph.enable(root)).enabled, true);
  assert.deepEqual(calls, Array(2).fill(['codegraph.js', 'status', '--json', root]));
});

test('已有索引需要重建时单独提示，不误报未启用或主动重建', async t => {
  const root = project(t);
  const graph = new ProjectGraph(locate, async (_, args) => {
    assert.equal(args[1], 'status');
    return ok({ initialized: true, projectPath: root, pendingChanges: { modified: 2 },
      index: { state: 'complete', reindexRecommended: true } });
  });
  const result = await graph.status(root);
  assert.ok(result.enabled);
  assert.match(result.message, /建议全量重建/);
  assert.ok(!result.canInitialize);
});

test('同一工作区并发状态检查只启动一个 CodeGraph CLI 进程', async t => {
  const root = project(t);
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  let runOptions: Parameters<CommandRunner>[2] | undefined;
  const graph = new ProjectGraph(locate, async (_, args, options) => {
    calls++;
    runOptions = options;
    assert.deepEqual(args, ['codegraph.js', 'status', '--json', root]);
    entered();
    await gate;
    return ok({ initialized: true, projectPath: root });
  });
  const first = graph.status(root);
  const second = graph.status(root + path.sep);
  await started;
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await first, { enabled: true, running: false, message: '已启用' });
  assert.deepEqual(await second, { enabled: true, running: false, message: '已启用' });
  assert.equal(calls, 1);
  assert.equal(runOptions?.timeoutMs, 60_000);
  assert.equal(runOptions?.env?.CODEGRAPH_NO_WATCH, '1');
  assert.equal(runOptions?.env?.CODEGRAPH_FORCE_WATCH, '0');
});

test('服务台状态检查超时可注入，避免把长状态命令当作成功', async t => {
  const root = project(t);
  const graph = new ProjectGraph(locate, async () => new Promise(resolve => {
    setTimeout(() => resolve(ok({ initialized: true, projectPath: root })), 30);
  }), { statusTimeoutMs: 10 });
  const result = await graph.status(root);
  assert.match(result.message, /超时/);
});

test('同一项目重复点击仅初始化一次，等待退出再确认，不阻塞另一个项目', async t => {
  const root = project(t);
  const other = project(t);
  let finish!: () => void;
  let start!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const entered = new Promise<void>(resolve => { start = resolve; });
  const calls: (readonly string[])[] = [];
  let done = false;
  let initOptions: Parameters<CommandRunner>[2] | undefined;
  const graph = new ProjectGraph(locate, async (_, args, options) => {
    if (args.at(-1) === other) return ok({ initialized: true, projectPath: other });
    calls.push(args);
    if (args[1] === 'init') {
      initOptions = options;
      start();
      await gate;
      done = true;
      return ok({});
    }
    return ok({ initialized: done, projectPath: root });
  });
  const first = graph.enable(root);
  const duplicate = graph.enable(root + path.sep);
  await entered;
  assert.equal((await graph.status(root)).running, true);
  assert.equal((await graph.status(other)).enabled, true);
  assert.equal(done, false);
  finish();
  assert.equal((await first).enabled, true);
  assert.deepEqual(await first, await duplicate);
  assert.deepEqual(calls, [
    ['codegraph.js', 'status', '--json', root],
    ['codegraph.js', 'init', '--yes', '--local-only', root],
    ['codegraph.js', 'status', '--json', root],
  ]);
  assert.ok(initOptions && initOptions.timeoutMs >= 600_000);
  assert.equal(initOptions.env?.CODEGRAPH_FORCE_WATCH, '1');
  assert.equal(initOptions.env?.CODEGRAPH_NO_WATCH, '0');
});

test('子工作区不会借用或同步上级索引，init 返回成功也要核对工作区', async t => {
  const root = project(t);
  const actions: string[] = [];
  const run: CommandRunner = async (_, args) => {
    actions.push(args[1]!);
    return ok({ initialized: true, projectPath: path.dirname(root), pendingChanges: { modified: 1 } });
  };
  const detector = createCodeGraphDetector({ locate, run });
  assert.equal((await detector.ensureFresh(root)).available, false);
  const graph = new ProjectGraph(locate, run);
  assert.equal((await graph.status(root)).enabled, false);
  assert.match((await graph.enable(root)).message, /未能确认/);
  assert.deepEqual(actions, ['status', 'status', 'status', 'init', 'status']);
});

test('CLI 缺失、状态异常和外部重建时不触发初始化', async t => {
  const root = project(t);
  const empty = new ProjectGraph(locate, async () => ok({ initialized: false }));
  assert.equal((await empty.status(root)).canInitialize, true);
  assert.match((await new ProjectGraph(() => undefined).enable(root)).message, /未找到/);
  let inits = 0;
  for (const result of [ok({}), { ...ok({ initialized: false }), timedOut: true },
    { ...ok({ initialized: false }), exitCode: 1 }, ok({ initialized: true, rebuildInProgress: true })]) {
    const graph = new ProjectGraph(locate, async (_, args) => {
      if (args.includes('init')) inits++;
      return result;
    });
    const state = await graph.enable(root);
    assert.equal(state.enabled, false);
    assert.ok(!state.canInitialize);
  }
  assert.equal(inits, 0);
});

test('初始化失败或超时会释放任务，允许再次启用，状态不泄露子进程输出', async t => {
  const root = project(t);
  let attempts = 0;
  const graph = new ProjectGraph(locate, async (_, args) => {
    if (!args.includes('init')) return ok({ initialized: attempts === 3 });
    attempts++;
    if (attempts === 3) return ok({});
    return { exitCode: 1, stdout: '', stderr: 'private output', timedOut: attempts === 2 };
  });
  const fail = await graph.enable(root);
  assert.match(fail.message, /失败/);
  assert.doesNotMatch(fail.message, /private/);
  assert.equal((await graph.status(root)).running, false);
  assert.match((await graph.enable(root)).message, /超时/);
  assert.equal((await graph.enable(root)).enabled, true);
});

test('禁止通过项目目录链接、索引目录链接、数据库硬链接启动 CodeGraph', async t => {
  const root = project(t);
  const other = project(t);
  const alias = path.join(root, 'linked');
  const name = '.codegraph';
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(other, alias, type);
  symlinkSync(other, path.join(root, name), type);
  let calls = 0;
  const graph = new ProjectGraph(locate, async () => { calls++; return ok({ initialized: false }); });
  assert.equal((await graph.enable(alias)).enabled, false);
  assert.equal((await graph.enable(root)).enabled, false);
  mkdirSync(path.join(other, name));
  writeFileSync(path.join(root, 'keep'), '');
  linkSync(path.join(root, 'keep'), path.join(other, name, 'codegraph.db'));
  assert.equal((await graph.enable(other)).enabled, false);
  assert.equal(calls, 0);
});
