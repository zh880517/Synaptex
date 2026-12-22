/**
 * Settings 服务门面集成测试：真实文件行为（备份/原子写/回滚）+ 假组件（build/swap/dispose）。
 *
 * 断言口径：磁盘字节、备份内容、当前句柄、调用顺序；失败注入走可注入 FileOps / 定时器。
 * 不写用户目录（只用 makeTempDir 的 <repo>/.tmp/tests）。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  type ApplySettingsHooks,
  type ConfigBackupInfo,
  type SettingsService,
  SettingsError,
  createSettingsService,
  digestOf,
  nodeFileOps,
  readConfigSnapshot,
  serializeConfig,
} from '../src/settings/index.js';
import type { FileOps, SettingsPatch, TimerApi } from '../src/settings/index.js';
import { ConfigValidationError, defaultConfig, loadConfig, parseConfig } from '../src/config.js';
import type { AppConfig } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { fakeTimers, faultyFs, tick } from './helpers/settings-fs.js';

interface Handle {
  tag: string;
  config: AppConfig;
}

const BASE_RAW: Record<string, unknown> = {
  openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1' },
  gateway: { topK: 5 },
  answer: { mode: 'auto' },
  llm: {
    baseUrl: 'https://llm.example/v1',
    model: 'deepseek-flash',
    apiKeyEnv: 'LITLLM_API_KEY',
    api: 'chat-completions',
  },
};

interface HarnessOptions {
  raw?: Record<string, unknown> | null;
  build?: (config: AppConfig) => Promise<Handle> | Handle;
  dispose?: (handle: Handle) => Promise<void> | void;
  /** 伴随写钩子（T3 语义）：按 per-call hooks 注入每次 apply/restore。 */
  beforePersist?: (next: AppConfig) => Promise<void> | void;
  afterRollback?: (next: AppConfig, cause: unknown) => Promise<void> | void;
  fs?: FileOps;
  timers?: TimerApi;
  buildTimeoutMs?: number;
  drainTimeoutMs?: number;
  disposeTimeoutMs?: number;
  failSwapAt?: number;
}

interface Harness {
  dir: string;
  file: string;
  service: SettingsService<Handle>;
  builds: AppConfig[];
  disposed: string[];
  swaps: string[];
  logs: string[];
  errors: string[];
  current(): Handle;
  cleanup(): void;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const dir = makeTempDir('settings-service-');
  const file = path.join(dir, 'config.json');
  if (options.raw !== null) writeFileSync(file, serializeConfig(options.raw ?? BASE_RAW), 'utf8');

  const builds: AppConfig[] = [];
  const disposed: string[] = [];
  const swaps: string[] = [];
  const logs: string[] = [];
  const errors: string[] = [];

  const initial: Handle = { tag: 'initial', config: defaultConfig() };
  let current = initial;
  let swapCount = 0;

  const inner = createSettingsService<Handle>({
    configPath: file,
    dataDir: dir,
    initialConfig: initial.config,
    components: {
      current: () => current,
      swap: (next) => {
        swapCount += 1;
        if (options.failSwapAt !== undefined && swapCount === options.failSwapAt) {
          throw new Error('swap 注入失败');
        }
        current = next;
        swaps.push(next.tag);
      },
    },
    build: (config) => {
      builds.push(config);
      if (options.build !== undefined) return options.build(config);
      return { tag: `v${builds.length}`, config };
    },
    dispose: (handle) => {
      disposed.push(handle.tag);
      return options.dispose?.(handle);
    },
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    ...(options.buildTimeoutMs === undefined ? {} : { buildTimeoutMs: options.buildTimeoutMs }),
    ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
    ...(options.disposeTimeoutMs === undefined ? {} : { disposeTimeoutMs: options.disposeTimeoutMs }),
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
  });

  // 伴随写钩子按 per-call 注入（T3 语义：不存在构造期全局钩子）。
  const harnessHooks: ApplySettingsHooks = {
    ...(options.beforePersist === undefined ? {} : { beforePersist: options.beforePersist }),
    ...(options.afterRollback === undefined ? {} : { afterRollback: options.afterRollback }),
  };
  const withHooks = (runOptions: { reason?: string; expectedDigest?: string; hooks?: ApplySettingsHooks } = {}) => ({
    ...runOptions,
    ...(options.beforePersist === undefined && options.afterRollback === undefined
      ? {}
      : { hooks: { ...harnessHooks, ...(runOptions.hooks ?? {}) } }),
  });
  const service: SettingsService<Handle> = {
    snapshot: () => inner.snapshot(),
    config: () => inner.config(),
    apply: (patch, runOptions = {}) => inner.apply(patch, withHooks(runOptions)),
    applyDocument: (nextRaw, runOptions = {}) => inner.applyDocument(nextRaw, withHooks(runOptions)),
    restore: (backupPath, runOptions = {}) => inner.restore(backupPath, withHooks(runOptions)),
    listBackups: () => inner.listBackups(),
    dispose: () => inner.dispose(),
  };

  return {
    dir,
    file,
    service,
    builds,
    disposed,
    swaps,
    logs,
    errors,
    current: () => current,
    cleanup: () => cleanupTempDir(dir),
  };
}

const EFFORT_HIGH: SettingsPatch = { sections: { llm: { reasoningEffort: 'high' } } };

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function isSettingsError(err: unknown, code: string): boolean {
  return err instanceof SettingsError && err.code === code;
}

async function catchError(promise: Promise<unknown>): Promise<SettingsError> {
  try {
    await promise;
  } catch (err) {
    assert.equal(err instanceof SettingsError, true, `应抛 SettingsError，实际: ${String(err)}`);
    return err as SettingsError;
  }
  assert.fail('应抛错但成功返回');
}

function backupsOf(harness: Harness): ConfigBackupInfo[] {
  return harness.service.listBackups();
}

test('apply：同值 patch → noop，不写盘/不 build/不 swap，字节与 mtime 不变', async () => {
  const harness = createHarness();
  try {
    const before = statSync(harness.file);
    const result = await harness.service.apply({ sections: { gateway: { topK: 5 } } });
    const after = statSync(harness.file);
    assert.equal(result.noop, true);
    assert.deepEqual(result.changed, []);
    assert.deepEqual(result.diff, { changed: [], truncated: false });
    assert.equal(result.digest, digestOf(readFileSync(harness.file, 'utf8')));
    assert.equal(harness.builds.length, 0, 'noop 不得 build');
    assert.deepEqual(harness.swaps, [], 'noop 不得 swap');
    assert.equal(backupsOf(harness).length, 0, 'noop 不得备份');
    assert.equal(after.mtimeMs, before.mtimeMs, 'noop 不得触盘');
  } finally {
    harness.cleanup();
  }
});

test('apply：正常保存 → build/备份/原子写/swap/dispose 各 1 次，返回 diff 与 digest', async () => {
  const harness = createHarness();
  try {
    const oldText = readFileSync(harness.file, 'utf8');
    const result = await harness.service.apply(EFFORT_HIGH, { reason: 'llm.save' });
    const newText = readFileSync(harness.file, 'utf8');
    assert.equal(result.noop, false);
    assert.deepEqual(result.changed, ['llm.reasoningEffort']);
    // diff 的输入是 raw 文档：旧文件没有该键 → 报 added（不是 value）。
    assert.equal(result.diff.changed[0]?.kind, 'added');
    assert.equal(result.diff.changed[0]?.after, 'high');
    assert.equal(result.digest, digestOf(newText));
    assert.equal(harness.builds.length, 1);
    assert.deepEqual(harness.swaps, ['v1']);
    assert.deepEqual(harness.disposed, ['initial']);
    assert.equal(harness.service.config().llm?.reasoningEffort, 'high');
    assert.deepEqual(harness.current().config.llm?.reasoningEffort, 'high');
    assert.equal(result.requiresRestart, false);
    assert.equal(result.disposeTimedOut, false);

    const backups = backupsOf(harness);
    assert.equal(backups.length, 1);
    assert.equal(result.backupPath, backups[0]?.path);
    assert.equal(readFileSync(backups[0]?.path ?? '', 'utf8'), oldText, '备份必须是写前字节');
    assert.match(result.backupPath ?? '', /config\.json\.bak-\d{14}/);
  } finally {
    harness.cleanup();
  }
});

test('apply：非法 reasoningEffort → EINVALID（字段级），不写盘、不备份、不 build', async () => {
  const harness = createHarness();
  try {
    const before = readFileSync(harness.file, 'utf8');
    const error = await catchError(
      harness.service.apply({ sections: { llm: { reasoningEffort: 'max' as never } } }),
    );
    assert.equal(error.code, 'EINVALID');
    assert.equal(error.fields[0]?.path, 'llm.reasoningEffort');
    assert.match(error.fields[0]?.message ?? '', /auto\/off\/low\/medium\/high/);
    assert.equal(readFileSync(harness.file, 'utf8'), before);
    assert.equal(backupsOf(harness).length, 0);
    assert.equal(harness.builds.length, 0);
    assert.equal(harness.errors.length, 1, '失败应走 error 通道 1 行');
  } finally {
    harness.cleanup();
  }
});

test('apply：当前 config.json JSON 语法损坏 → EINVALID，文件不变、snapshot.invalid/config 如实', async () => {
  const harness = createHarness({ raw: null });
  try {
    writeFileSync(harness.file, '{ not json', 'utf8');
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EINVALID');
    assert.match(error.message, /无法解析/);
    assert.equal(readFileSync(harness.file, 'utf8'), '{ not json');
    const snapshot = harness.service.snapshot();
    assert.equal(snapshot.config, undefined);
    assert.equal(snapshot.invalid.length > 0, true);
    assert.equal(snapshot.invalid[0]?.path, '');
    assert.equal(harness.builds.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('apply：旧文档校验失败但 patch 修复 → 成功，备份为坏文档原始字节', async () => {
  const broken = {
    ...BASE_RAW,
    sources: [
      { id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'bad', enabled: true },
    ],
  };
  const harness = createHarness({ raw: broken });
  try {
    const brokenText = readFileSync(harness.file, 'utf8');
    assert.equal(harness.service.snapshot().config, undefined, '坏文档 snapshot.config 应为 undefined');
    const result = await harness.service.apply({
      sections: {
        sources: [
          { id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
        ],
      },
    });
    assert.equal(result.noop, false);
    assert.equal(harness.service.config().sources?.[0]?.scope, 'project');
    assert.equal(readFileSync(result.backupPath ?? '', 'utf8'), brokenText, '备份 = 修复前原始字节');
  } finally {
    harness.cleanup();
  }
});

test('apply：build 失败 → EBUILD，无备份/无写入、current 仍旧、不 dispose', async () => {
  const harness = createHarness({
    build: () => {
      throw new Error('build 注入失败');
    },
  });
  try {
    const before = readFileSync(harness.file, 'utf8');
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EBUILD');
    assert.match(error.message, /build 注入失败/);
    assert.equal(readFileSync(harness.file, 'utf8'), before);
    assert.equal(backupsOf(harness).length, 0);
    assert.equal(harness.current().tag, 'initial');
    assert.deepEqual(harness.disposed, [], 'build 失败没有新件可 dispose');
  } finally {
    harness.cleanup();
  }
});

test('apply：备份失败 → EBACKUP，文件未变、current 仍旧、丢弃新件', async () => {
  const fs = faultyFs({ open: { errno: 'EACCES', when: (target) => target.includes('.bak-') } });
  const harness = createHarness({ fs });
  try {
    const before = readFileSync(harness.file, 'utf8');
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EBACKUP');
    assert.equal(readFileSync(harness.file, 'utf8'), before, '备份失败不得动主文件');
    assert.equal(harness.current().tag, 'initial');
    assert.deepEqual(harness.disposed, ['v1'], '必须丢弃新件');
    assert.deepEqual(backupsOf(harness), []);
  } finally {
    harness.cleanup();
  }
});

test('apply：首次创建（文件不存在）+ 写后读回失败 → 删除新建文件，不留 0 字节 config.json', async () => {
  // 审查 I-1 回归：旧实现在“首次创建后失败”时把内存快照 '' 写回，留下 0 字节文件，
  // 下一次 loadConfig 会抛 JSON SyntaxError（配置永久损坏）。
  let reads = 0;
  const fs: FileOps = {
    ...nodeFileOps,
    readText: (file) => {
      reads += 1;
      const text = nodeFileOps.readText(file);
      // 文件不存在时事务快照/写前复核都读不到内容（exists=false 不调用 readText）；
      // 第 1 次读 = 写后读回校验：故意截断。
      return reads === 1 ? text.slice(0, 5) : text;
    },
  };
  const harness = createHarness({ raw: null, fs });
  try {
    assert.equal(existsSync(harness.file), false, '前置：config.json 不存在');
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EWRITE');
    assert.equal(existsSync(harness.file), false, '首次创建失败必须删除新建文件，不能留空文件');
    assert.equal(harness.current().tag, 'initial');
    // 关键副作用：文件不存在时 loadConfig 回落默认值，而不是抛 JSON SyntaxError。
    const reloaded = loadConfig(harness.file);
    assert.equal(reloaded.llm?.model, defaultConfig().llm?.model);
  } finally {
    harness.cleanup();
  }
});

test('apply：首次创建失败且文件已被外部改写 → 不删除（不误删外部写入）', async () => {
  // 审查 F-3 回归：回滚只能删「本次写进去的那份」。
  let reads = 0;
  let unlinked = false;
  const fs: FileOps = {
    ...nodeFileOps,
    readText: (target) => {
      reads += 1;
      const text = nodeFileOps.readText(target);
      if (reads === 1) {
        // 读回校验失败（截断）；同时模拟外部改写，使回滚看到的内容 != 本次写入。
        writeFileSync(target, '{"external":true}\n', 'utf8');
        return text.slice(0, 5);
      }
      return text;
    },
    unlink: (target) => {
      unlinked = true;
      nodeFileOps.unlink(target);
    },
  };
  const harness = createHarness({ raw: null, fs });
  try {
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EWRITE');
    // 回滚拒绝删除：错误必须如实报「未恢复」（rolledBack=false），而不是假装已回滚。
    assert.equal(error.rolledBack, false);
    assert.match(error.message, /未恢复|外部改写|未删除/);
    assert.equal(unlinked, false, '内容不匹配时不得删除文件');
    assert.equal(readFileSync(harness.file, 'utf8'), '{"external":true}\n', '外部写入必须保留');
  } finally {
    harness.cleanup();
  }
});

test('parseConfig：已知段非法类型/枚举/区间一律拒绝（审查 I-2）', () => {
  // 旧实现只“透传”这些段：`gateway: 5` 被 spread 静默丢弃后仍 applied=true，
  // `citationCheck: 'bogus'` 在 AnswerService 里落进 strict 分支。
  const rejects: Array<[string, unknown]> = [
    ['gateway', 5],
    ['openviking', 'http://x'],
    ['server', []],
    ['answer', true],
    ['gateway', { topK: 0 }],
    ['gateway', { globalWeight: 1.5 }],
    ['gateway', { candidateLimit: 'x' }],
    ['server', { port: 70000 }],
    ['server', { port: 0 }],
    ['openviking', { kbUri: '  ' }],
    ['answer', { citationCheck: 'bogus' }],
    ['answer', { mode: 'turbo' }],
    ['answer', { answerability: 'maybe' }],
    ['answer', { citationMinSupport: 2 }],
    ['answer', { budget: { maxToolCalls: -1 } }],
    ['answer', { budget: 5 }],
  ];
  for (const [key, value] of rejects) {
    assert.throws(
      () => parseConfig({ ...BASE_RAW, [key]: value }),
      (err: unknown) => err instanceof ConfigValidationError,
      `${key}=${JSON.stringify(value)} 应被拒绝`,
    );
  }
  // 合法旧配置不受影响。
  const ok = parseConfig(BASE_RAW);
  assert.equal(ok.gateway.topK, 5);
  assert.equal(ok.answer?.mode, 'auto');
});

test('parseConfig：openviking.baseUrl 含 userinfo 拒绝且错误不回显凭据', () => {
  assert.throws(
    () => parseConfig({ ...BASE_RAW, openviking: { ...(BASE_RAW.openviking as object), baseUrl: 'http://user:pw@127.0.0.1:1933' } }),
    (err: unknown) => {
      assert.ok(err instanceof ConfigValidationError);
      assert.match(err.message, /凭据/);
      assert.equal(err.message.includes('pw@'), false, `错误消息不得回显凭据: ${err.message}`);
      return true;
    },
  );
});

test('apply：原子写 rename 恒失败 → EWRITE + rolledBack=true，文件/备份/current 均为旧态', async () => {
  const timers = fakeTimers();
  const fs = faultyFs({ rename: { errno: 'EPERM' } });
  const harness = createHarness({ fs, timers });
  try {
    const before = readFileSync(harness.file, 'utf8');
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EWRITE');
    assert.equal(error.rolledBack, true);
    assert.match(error.message, /已重试 3 次/);
    assert.equal(readFileSync(harness.file, 'utf8'), before);
    const backups = backupsOf(harness);
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(backups[0]?.path ?? '', 'utf8'), before);
    assert.equal(harness.current().tag, 'initial');
    assert.deepEqual(harness.disposed, ['v1']);
    assert.deepEqual(timers.sleeps, [25, 50, 100], '重试间隔应为 25/50/100ms');
  } finally {
    harness.cleanup();
  }
});

test('apply：写后读回被截断 → EWRITE + rolledBack=true，用内存快照恢复旧字节', async () => {
  let truncated = false;
  const fs: FileOps = {
    ...nodeFileOps,
    readText: (file) => {
      const text = nodeFileOps.readText(file);
      if (truncated || !text.includes('"reasoningEffort": "high"')) return text;
      truncated = true;
      return text.slice(0, 5);
    },
  };
  const harness = createHarness({ fs });
  try {
    const before = readFileSync(harness.file, 'utf8');
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EWRITE');
    assert.equal(error.rolledBack, true);
    assert.match(error.message, /读回校验失败|不一致/);
    assert.equal(readFileSync(harness.file, 'utf8'), before, '必须恢复旧字节');
    assert.equal(harness.current().tag, 'initial');
  } finally {
    harness.cleanup();
  }
});

test('apply：swap 失败 → EAPPLY + rolledBack=true，回切旧件、回收新件、文件回滚', async () => {
  const harness = createHarness({ failSwapAt: 1 });
  try {
    const before = readFileSync(harness.file, 'utf8');
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EAPPLY');
    assert.equal(error.rolledBack, true);
    assert.equal(readFileSync(harness.file, 'utf8'), before);
    assert.equal(harness.current().tag, 'initial', 'swap 失败后 current 仍是旧件');
    assert.deepEqual(harness.disposed, ['v1'], '必须回收新件');
    assert.equal(harness.builds.length, 1);
  } finally {
    harness.cleanup();
  }
});

test('apply：旧组件 dispose 超时 → 成功但 disposeTimedOut=true，日志含超时，current 是新件', async () => {
  const timers = fakeTimers();
  const harness = createHarness({
    timers,
    drainTimeoutMs: 5,
    dispose: () => new Promise<void>(() => undefined),
  });
  try {
    const pending = harness.service.apply(EFFORT_HIGH);
    await tick();
    timers.fire();
    const result = await pending;
    assert.equal(result.disposeTimedOut, true);
    assert.equal(harness.current().tag, 'v1');
    assert.equal(harness.logs.filter((line) => line.includes('超时')).length, 1);
    assert.equal(harness.service.config().llm?.reasoningEffort, 'high');
  } finally {
    harness.cleanup();
  }
});

test('apply：旧组件 dispose 抛错 → 成功但 disposeError 有值，error 通道 1 行', async () => {
  const harness = createHarness({
    dispose: () => {
      throw new Error('dispose 注入失败');
    },
  });
  try {
    const result = await harness.service.apply(EFFORT_HIGH);
    assert.match(result.disposeError ?? '', /dispose 注入失败/);
    assert.equal(harness.current().tag, 'v1');
    assert.equal(harness.errors.length, 1);
  } finally {
    harness.cleanup();
  }
});

test('apply：并发两次按 FIFO 串行，第二个备份 = 第一次写入后的字节，最终为第二次结果', async () => {
  const buildOrder: string[] = [];
  const firstBuild = deferred<Handle>();
  let calls = 0;
  const harness = createHarness({
    build: (config) => {
      calls += 1;
      buildOrder.push(calls === 1 ? 'first' : 'second');
      return calls === 1 ? firstBuild.promise : { tag: 'v2', config };
    },
  });
  try {
    const original = readFileSync(harness.file, 'utf8');
    const first = harness.service.apply(EFFORT_HIGH);
    const second = harness.service.apply({ sections: { answer: { mode: 'deep' } } });
    await tick();
    assert.deepEqual(buildOrder, ['first'], '第二个 build 必须在第一个完成后才开始');
    firstBuild.resolve({ tag: 'v1', config: harness.service.config() });
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.deepEqual(buildOrder, ['first', 'second']);
    assert.equal(firstResult.noop, false);
    assert.equal(secondResult.noop, false);
    const backups = backupsOf(harness);
    assert.equal(backups.length, 2);
    assert.equal(readFileSync(backups[0]?.path ?? '', 'utf8'), original, '第一个备份 = 原文件');
    assert.equal(
      readFileSync(backups[1]?.path ?? '', 'utf8'),
      serializeConfig({ ...BASE_RAW, llm: { ...(BASE_RAW.llm as object), reasoningEffort: 'high' } }),
      '第二个备份 = 第一次写入后的字节',
    );
    const finalRaw = readConfigSnapshot(harness.file).raw;
    assert.equal((finalRaw.llm as Record<string, unknown>).reasoningEffort, 'high');
    assert.equal((finalRaw.answer as Record<string, unknown>).mode, 'deep');
    assert.equal(harness.current().tag, 'v2');
  } finally {
    harness.cleanup();
  }
});

test('apply：expectedDigest 不匹配 → ECONFLICT，不 build、不写盘', async () => {
  const harness = createHarness();
  try {
    const before = readFileSync(harness.file, 'utf8');
    const error = await catchError(
      harness.service.apply(EFFORT_HIGH, { expectedDigest: 'deadbeefdeadbeef' }),
    );
    assert.equal(error.code, 'ECONFLICT');
    assert.match(error.message, /文件指纹不匹配/);
    assert.equal(readFileSync(harness.file, 'utf8'), before);
    assert.equal(harness.builds.length, 0);
    assert.equal(backupsOf(harness).length, 0);
  } finally {
    harness.cleanup();
  }
});

test('apply：build 期间文件被外部改写 → 写前复核 ECONFLICT，丢弃新件、不回滚外部内容', async () => {
  const external = serializeConfig({ ...BASE_RAW, gateway: { topK: 42 } });
  const ref: { file: string } = { file: '' };
  const harness = createHarness({
    build: (config) => {
      writeFileSync(ref.file, external, 'utf8');
      return { tag: 'external-race', config };
    },
  });
  try {
    ref.file = harness.file;
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'ECONFLICT');
    assert.equal(readFileSync(harness.file, 'utf8'), external, '不得回滚掉外部写入');
    assert.equal(harness.current().tag, 'initial');
    assert.deepEqual(harness.disposed, ['external-race'], '必须丢弃新件');
    assert.equal(backupsOf(harness).length, 0, '写前复核失败不得留备份');
  } finally {
    harness.cleanup();
  }
});

test('restore：恢复第一个备份 → 文件回到该内容、config() 更新，且 restore 自身备份当前内容', async () => {
  const harness = createHarness();
  try {
    const original = readFileSync(harness.file, 'utf8');
    await harness.service.apply(EFFORT_HIGH);
    const afterFirst = readFileSync(harness.file, 'utf8');
    const firstBackup = backupsOf(harness)[0]?.path ?? '';
    assert.equal(readFileSync(firstBackup, 'utf8'), original);

    const result = await harness.service.restore(firstBackup, { reason: 'restore.test' });
    assert.equal(result.noop, false);
    assert.deepEqual(result.changed, ['llm.reasoningEffort']);
    assert.equal(readFileSync(harness.file, 'utf8'), original, '文件应回到备份内容');
    assert.equal(harness.service.config().llm?.reasoningEffort, 'auto');
    const backups = backupsOf(harness);
    assert.equal(backups.length, 2, 'restore 自身应产生一个「当前内容」的备份');
    assert.equal(readFileSync(backups[1]?.path ?? '', 'utf8'), afterFirst);
  } finally {
    harness.cleanup();
  }
});

test('restore：非法路径（越界/非 .bak-）→ ERESTORE，且不读取、不写入', async () => {
  const harness = createHarness();
  try {
    const before = readFileSync(harness.file, 'utf8');
    const outside = path.join(harness.dir, '..', 'config.json');
    const cases = [outside, path.join(harness.dir, 'not-a-backup.json'), path.join(harness.dir, 'x.bak-1')];
    for (const candidate of cases) {
      const error = await catchError(harness.service.restore(candidate));
      assert.equal(error.code, 'ERESTORE');
    }
    assert.equal(readFileSync(harness.file, 'utf8'), before);
    assert.equal(backupsOf(harness).length, 0);
  } finally {
    harness.cleanup();
  }
});

test('diff：memoryTools[0].env.TOKEN 变化 → sensitive/***，日志不含原值；>50 变化 truncated', async () => {
  const secretRaw = {
    ...BASE_RAW,
    memoryTools: [{ id: 'm', transport: 'mcp', command: 'node', env: { TOKEN: 'old-secret-value' } }],
  };
  const harness = createHarness({ raw: secretRaw });
  try {
    const result = await harness.service.apply({
      sections: {
        memoryTools: [{ id: 'm', transport: 'mcp', command: 'node', env: { TOKEN: 'new-secret-value' } }],
      },
    });
    const entry = result.diff.changed.find((item) => item.path === 'memoryTools[0].env.TOKEN');
    assert.notEqual(entry, undefined, `应命中 env.TOKEN，实际: ${JSON.stringify(result.diff.changed)}`);
    assert.equal(entry?.sensitive, true);
    assert.equal(entry?.before, '***');
    assert.equal(entry?.after, '***');
    for (const line of [...harness.logs, ...harness.errors]) {
      assert.equal(line.includes('old-secret-value'), false, `日志泄漏旧值: ${line}`);
      assert.equal(line.includes('new-secret-value'), false, `日志泄漏新值: ${line}`);
    }
    const newText = readFileSync(harness.file, 'utf8');
    assert.equal(newText.includes('new-secret-value'), true, '配置文件本身允许保存合法 env（只是不回显）');
  } finally {
    harness.cleanup();
  }

  const big = createHarness();
  try {
    const added: Record<string, unknown> = {};
    for (let index = 0; index < 60; index += 1) added[`extra${index}`] = index;
    const result = await big.service.applyDocument({ ...BASE_RAW, ...added });
    assert.equal(result.diff.truncated, true);
    assert.equal(result.diff.changed.length, 50);
  } finally {
    big.cleanup();
  }
});

test('beforePersist：顺序 build → beforePersist → 备份 → 写盘；失败则不备份/不写/afterRollback 1 次', async () => {
  const events: string[] = [];
  const baseFs = nodeFileOps;
  const fs: FileOps = {
    ...baseFs,
    open: (file, flags, mode) => {
      if (file.includes('.bak-')) events.push('backup');
      return baseFs.open(file, flags, mode);
    },
    // rename 只在主配置原子写时发生（备份不 rename）：用它标记「写盘提交」。
    rename: (from, to) => {
      events.push('write');
      baseFs.rename(from, to);
    },
  };
  const harness = createHarness({
    fs,
    build: (config) => {
      events.push('build');
      return { tag: 'v1', config };
    },
    beforePersist: () => {
      events.push('beforePersist');
    },
    afterRollback: () => {
      events.push('afterRollback');
    },
  });
  try {
    await harness.service.apply(EFFORT_HIGH);
    assert.deepEqual(events, ['build', 'beforePersist', 'backup', 'write'], '顺序必须是 build → beforePersist → 备份 → 写盘');
    assert.equal(harness.builds.length, 1, 'build 恰好 1 次');
  } finally {
    harness.cleanup();
  }

  const order: string[] = [];
  const failing = createHarness({
    beforePersist: () => {
      order.push('beforePersist');
      throw new Error('伴随写失败');
    },
    afterRollback: () => {
      order.push('afterRollback');
    },
  });
  try {
    const before = readFileSync(failing.file, 'utf8');
    const error = await catchError(failing.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EBUILD');
    assert.deepEqual(order, ['beforePersist', 'afterRollback'], 'afterRollback 恰好 1 次且顺序正确');
    assert.equal(readFileSync(failing.file, 'utf8'), before, 'config 不得被写');
    assert.equal(backupsOf(failing).length, 0, '伴随写失败不得产生备份');
    assert.equal(failing.current().tag, 'initial');
  } finally {
    failing.cleanup();
  }
});

test('beforePersist 成功但写盘失败 → afterRollback 1 次、rolledBack=true、文件为旧字节', async () => {
  const order: string[] = [];
  const fs = faultyFs({ rename: { errno: 'EPERM' } });
  const harness = createHarness({
    fs,
    timers: fakeTimers(),
    beforePersist: () => {
      order.push('beforePersist');
    },
    afterRollback: () => {
      order.push('afterRollback');
    },
  });
  try {
    const before = readFileSync(harness.file, 'utf8');
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EWRITE');
    assert.equal(error.rolledBack, true);
    assert.deepEqual(order, ['beforePersist', 'afterRollback']);
    assert.equal(readFileSync(harness.file, 'utf8'), before);
    assert.equal(existsSync(harness.file), true);
  } finally {
    harness.cleanup();
  }
});

test('apply：未知配置段 → EINVALID 且不写盘；patch 里的 null 删除键生效', async () => {
  const harness = createHarness();
  try {
    const before = readFileSync(harness.file, 'utf8');
    const unknown = await catchError(
      harness.service.apply({ sections: { nope: { x: 1 } } } as unknown as SettingsPatch),
    );
    assert.equal(unknown.code, 'EINVALID');
    assert.equal(unknown.fields[0]?.path, 'nope');
    assert.equal(readFileSync(harness.file, 'utf8'), before, '未知段不得写盘');

    const result = await harness.service.apply({ sections: { llm: null } } as unknown as SettingsPatch);
    assert.equal(result.noop, false);
    assert.deepEqual(result.changed, ['llm']);
    assert.equal(result.diff.changed[0]?.kind, 'removed');
    assert.equal('llm' in readConfigSnapshot(harness.file).raw, false, 'null 应删除该键');
    assert.equal(harness.service.config().llm?.reasoningEffort, 'auto', '删除后回到默认值');
  } finally {
    harness.cleanup();
  }
});

test('dispose：幂等；关闭后写入返回 EAPPLY（rejected，不同步抛）', async () => {
  const harness = createHarness();
  try {
    await harness.service.dispose();
    await harness.service.dispose();
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EAPPLY');
    assert.match(error.message, /已关闭/);
    assert.equal(harness.builds.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('apply：首次创建成功（config.json 不存在）→ 创建文件、无备份、current 为新件、可重载', async () => {
  const harness = createHarness({ raw: null });
  try {
    assert.equal(existsSync(harness.file), false, '前置：config.json 不存在');
    const result = await harness.service.apply(EFFORT_HIGH);
    assert.equal(result.noop, false);
    assert.equal(result.backupPath, undefined, '首次创建无备份');
    assert.equal(existsSync(harness.file), true);
    assert.equal(
      readFileSync(harness.file, 'utf8'),
      serializeConfig({ llm: { reasoningEffort: 'high' } }),
      '首建写入 = 合并后文档的 canonical 字节',
    );
    assert.equal(loadConfig(harness.file).llm?.reasoningEffort, 'high');
    assert.equal(harness.current().tag, 'v1');
    assert.deepEqual(harness.disposed, ['initial']);
    assert.deepEqual(backupsOf(harness), []);
    assert.deepEqual(
      readdirSync(harness.dir).filter((name) => name.startsWith('.tmp-config-')),
      [],
      '不得残留临时文件',
    );
  } finally {
    harness.cleanup();
  }
});

test('apply：首次创建 + swap 失败 → 删除新建文件（非 0 字节），loadConfig 回落默认值', async () => {
  const harness = createHarness({ raw: null, failSwapAt: 1 });
  try {
    const error = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(error.code, 'EAPPLY');
    assert.equal(error.rolledBack, true);
    assert.equal(existsSync(harness.file), false, '首建失败必须删除文件，不能留 0 字节 config.json');
    assert.deepEqual(harness.disposed, ['v1'], '必须回收新件');
    assert.equal(harness.current().tag, 'initial');
    // 文件不存在时 loadConfig 回落默认值，而不是抛 JSON SyntaxError。
    assert.equal(loadConfig(harness.file).llm?.reasoningEffort, 'auto');
  } finally {
    harness.cleanup();
  }
});

test('apply：5 个已知段的非法值 → EINVALID，磁盘字节与 current 不变（写路径 I-2）', async () => {
  const harness = createHarness();
  try {
    const before = readFileSync(harness.file, 'utf8');
    const cases: Array<[string, unknown]> = [
      ['openviking', 5],
      ['openviking', { baseUrl: 'http://u:p@127.0.0.1:1933' }],
      ['server', []],
      ['server', { port: 70_000 }],
      ['gateway', 5],
      ['gateway', { docWeight: 1.5 }],
      ['answer', true],
      ['answer', { mode: 'nope' }],
      ['answer', { citationCheck: 'bogus' }],
      ['llm', 'x'],
      ['llm', { reasoningEffort: 'max' }],
    ];
    for (const [section, value] of cases) {
      const label = `${section}=${JSON.stringify(value)}`;
      const error = await catchError(
        harness.service.apply({ sections: { [section]: value } } as unknown as SettingsPatch),
      );
      assert.equal(error.code, 'EINVALID', `${label}: code=${error.code}`);
      assert.equal(error.fields.length > 0, true, `${label}: 应有字段级错误`);
      assert.equal(error.fields[0]?.path.startsWith(section), true, `${label}: field path=${error.fields[0]?.path}`);
      assert.equal(readFileSync(harness.file, 'utf8'), before, `${label}: 不得写盘`);
      assert.equal(harness.current().tag, 'initial', `${label}: current 必须仍旧`);
    }
    assert.equal(harness.builds.length, 0, '校验失败不得 build');
    assert.deepEqual(backupsOf(harness), [], '校验失败不得备份');
  } finally {
    harness.cleanup();
  }
});

test('apply：明文密钥槽位（llm.apiKey）→ EINVALID，消息不回显密钥、磁盘不变', async () => {
  const secret = 'sk-live-DO-NOT-STORE';
  const harness = createHarness();
  try {
    const before = readFileSync(harness.file, 'utf8');
    const patchError = await catchError(
      harness.service.apply({ sections: { llm: { apiKey: secret } } } as unknown as SettingsPatch),
    );
    assert.equal(patchError.code, 'EINVALID');
    assert.equal(patchError.fields[0]?.path, 'llm.apiKey');
    assert.equal(patchError.message.includes(secret), false, `错误消息不得回显密钥: ${patchError.message}`);
    assert.equal(readFileSync(harness.file, 'utf8'), before, 'patch 路径不得写入明文密钥');

    const documentError = await catchError(
      harness.service.applyDocument({ ...BASE_RAW, llm: { ...(BASE_RAW.llm as object), apiKey: secret } }),
    );
    assert.equal(documentError.code, 'EINVALID');
    assert.equal(documentError.fields[0]?.path, 'llm.apiKey');
    assert.equal(documentError.message.includes(secret), false);
    assert.equal(readFileSync(harness.file, 'utf8'), before, 'document 路径不得写入明文密钥');
    assert.equal(harness.builds.length, 0, '被拒绝的写入不得 build');
    assert.equal(harness.current().tag, 'initial');
  } finally {
    harness.cleanup();
  }
});

test('restore：备份缺失/坏 JSON/内容非法/非对象 → ERESTORE，文件与 current 不变', async () => {
  const harness = createHarness();
  try {
    const before = readFileSync(harness.file, 'utf8');
    const stamp = '20261207172100';
    const missing = path.join(harness.dir, `config.json.bak-${stamp}`);
    const badJson = path.join(harness.dir, `config.json.bak-${stamp}-2`);
    const badConfig = path.join(harness.dir, `config.json.bak-${stamp}-3`);
    const nonObject = path.join(harness.dir, `config.json.bak-${stamp}-4`);
    writeFileSync(badJson, '{ not json', 'utf8');
    writeFileSync(badConfig, JSON.stringify({ gateway: 5 }), 'utf8');
    writeFileSync(nonObject, '[]', 'utf8');
    const cases: Array<[string, RegExp]> = [
      [missing, /不可用/],
      [badJson, /不是合法 JSON/],
      [badConfig, /校验失败/],
      [nonObject, /校验失败/],
    ];
    for (const [candidate, pattern] of cases) {
      const error = await catchError(harness.service.restore(candidate));
      assert.equal(error.code, 'ERESTORE', `${path.basename(candidate)}: code=${error.code}`);
      assert.match(error.message, pattern);
    }
    assert.equal(readFileSync(harness.file, 'utf8'), before, '失败的 restore 不得写主文件');
    assert.equal(harness.builds.length, 0, '失败的 restore 不得 build');
    assert.equal(harness.current().tag, 'initial');
    // 只应看到本用例手工放入的 3 个备份文件，restore 失败不得再产生新备份。
    assert.equal(backupsOf(harness).length, 3, '失败的 restore 不得产生新备份');
  } finally {
    harness.cleanup();
  }
});

test('diff：未知键中的 URL userinfo 脱敏（applyDocument 路径），日志不含凭据', async () => {
  const harness = createHarness({
    raw: { ...BASE_RAW, experimental: { apiUrl: 'http://alice:s3cr3t@host/x' } },
  });
  try {
    const result = await harness.service.applyDocument({
      ...BASE_RAW,
      experimental: { apiUrl: 'http://bob:hunter2@host/x' },
    });
    const entry = result.diff.changed.find((item) => item.path === 'experimental.apiUrl');
    assert.notEqual(entry, undefined, `diff 应命中 experimental.apiUrl: ${JSON.stringify(result.diff.changed)}`);
    assert.match(String(entry?.before), /\*\*\*@host\/x/);
    assert.equal(String(entry?.before).includes('alice'), false, 'before 不得含用户名');
    assert.equal(String(entry?.before).includes('s3cr3t'), false, 'before 不得含密码');
    assert.equal(String(entry?.after).includes('bob'), false, 'after 不得含用户名');
    assert.equal(String(entry?.after).includes('hunter2'), false, 'after 不得含密码');
    for (const line of [...harness.logs, ...harness.errors]) {
      assert.equal(line.includes('alice'), false, `日志泄漏用户名: ${line}`);
      assert.equal(line.includes('s3cr3t'), false, `日志泄漏密码: ${line}`);
      assert.equal(line.includes('hunter2'), false, `日志泄漏密码: ${line}`);
    }
  } finally {
    harness.cleanup();
  }
});

test('apply：未知顶层/嵌套键在写入后保留（写回不丢未知键）', async () => {
  const raw = { ...BASE_RAW, experimental: { x: 1, nested: { y: 2 } } };
  const harness = createHarness({ raw });
  try {
    await harness.service.apply({ sections: { gateway: { topK: 6 } } });
    const after = JSON.parse(readFileSync(harness.file, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(after.experimental, { x: 1, nested: { y: 2 } }, '未知键必须原样写回');
    assert.equal((after.gateway as Record<string, unknown>).topK, 6);
  } finally {
    harness.cleanup();
  }
});

test('apply：嵌套 null 删除子键（gateway.topK:null）→ 文件不再含该键，回默认值', async () => {
  const harness = createHarness();
  try {
    const result = await harness.service.apply({
      sections: { gateway: { topK: null } },
    } as unknown as SettingsPatch);
    assert.equal(result.noop, false);
    assert.deepEqual(result.changed, ['gateway.topK']);
    assert.equal(result.diff.changed[0]?.kind, 'removed');
    const raw = readConfigSnapshot(harness.file).raw;
    assert.equal('topK' in (raw.gateway as Record<string, unknown>), false, '嵌套 null 应删除该键');
    assert.equal(harness.service.config().gateway.topK, 5, '删除后回到默认值');
  } finally {
    harness.cleanup();
  }
});

// ---------------------------------------------------------------------------
// I-7（F-1）：dispose 必须等待队列中/在途事务结束，且不会在 swap 之后释放
// ---------------------------------------------------------------------------

test('dispose：等待在途事务结束（swap 后才返回）、期间新 apply 被 EAPPLY 拒绝', async () => {
  const gate = deferred<void>();
  const harness = createHarness({
    build: async (config) => {
      await gate.promise;
      return { tag: 'slow', config };
    },
  });
  try {
    const pending = harness.service.apply(EFFORT_HIGH);
    // 让 apply 进入 build（已占住 FIFO）。
    await tick();
    const startedAt = Date.now();
    const dispose = harness.service.dispose();
    // dispose 不得在事务结束前返回。
    let disposeSettled = false;
    void dispose.then(() => {
      disposeSettled = true;
    });
    await tick();
    assert.equal(disposeSettled, false, 'dispose 必须等待在途事务');
    assert.equal(harness.current().tag, 'initial', 'dispose 等待期间不得 swap');
    // 关闭期间到达的 apply 立即被拒绝（rejected，不同步抛）。
    const rejected = await catchError(harness.service.apply(EFFORT_HIGH));
    assert.equal(rejected.code, 'EAPPLY');
    assert.match(rejected.message, /已关闭/);
    // 放行事务：dispose 必须在 swap + dispose(旧件) 之后才返回。
    let disposeSettledBeforeBusy = false;
    void dispose.then(() => {
      disposeSettledBeforeBusy = harness.current().tag === 'slow';
    });
    gate.resolve();
    await pending;
    await dispose;
    await tick();
    assert.equal(harness.current().tag, 'slow', '在途事务必须完成并 swap');
    assert.deepEqual(harness.disposed, ['initial'], '旧件必须被释放');
    assert.equal(disposeSettledBeforeBusy, true, 'dispose 返回时 swap 已发生');
    assert.equal(harness.builds.length, 1, '关闭后的 apply 不得触发 build');
    assert.ok(Date.now() - startedAt >= 0);
  } finally {
    harness.cleanup();
  }
});

test('dispose：在途事务超过 disposeTimeoutMs → 记录超时并返回（不取消底层事务）', async () => {
  const gate = deferred<void>();
  const harness = createHarness({
    disposeTimeoutMs: 10,
    build: async (config) => {
      await gate.promise;
      return { tag: 'late', config };
    },
  });
  try {
    const pending = harness.service.apply(EFFORT_HIGH);
    await tick();
    const dispose = harness.service.dispose();
    // 10ms 超时后 dispose 必须返回（不无限等）。
    await dispose;
    assert.ok(
      harness.errors.some((line) => line.includes('等待在途事务超时')),
      `应记录超时日志: ${harness.errors.join(' | ')}`,
    );
    assert.equal(harness.current().tag, 'initial', '超时返回后底层事务仍未完成');
    // 底层事务不被取消：放行后仍会完成并 swap（此时已过了 dispose）。
    gate.resolve();
    await pending;
    assert.equal(harness.current().tag, 'late');
  } finally {
    harness.cleanup();
  }
});

test('published digest and config switch together before drain; external edits conflict', async () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { resolve, promise };
  }
  const drain = deferred();
  const swapped = deferred();
  const h = createHarness({ dispose: () => { swapped.resolve(); return drain.promise; } });
  const pending = h.service.apply(EFFORT_HIGH);
  try {
    await swapped.promise;
    const snapshot = h.service.snapshot();
    assert.equal(h.current().config, h.service.config());
    assert.equal(snapshot.digest, digestOf(readFileSync(h.file, 'utf8')));
    drain.resolve();
    await pending;
    writeFileSync(h.file, serializeConfig(BASE_RAW));
    assert.equal(h.service.snapshot().digest, snapshot.digest);
    await assert.rejects(h.service.apply(EFFORT_HIGH), { code: 'ECONFLICT' });
  } finally { drain.resolve(); await pending; h.cleanup(); }
});
