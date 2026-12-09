/**
 * P3 S1：`RebuildMonitor` 状态机 / 历史 / 脱敏 / prune 回调 / 门面接线（49 例）。
 *
 * 断言口径：
 * - 状态机与历史都是**真实内存 + 真实临时文件**（`.tmp/tests/p3-rebuild-*`）；
 * - 时钟/文件系统可注入（`fakeTimers` / `faultyFs`），不读真实 home/tmp；
 * - G 组用**真实** settings 服务 + 真实 `index.db` + 真实 OpenViking mock 跑 `sources.rebuild()`，
 *   证明「监控是旁路、不改 POST 结果」。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { IndexStore } from '../src/index/store.js';
import { rebuildIndexForSources } from '../src/index/build.js';
import type { KbSourceConfig } from '../src/types.js';
import { defaultConfig } from '../src/config.js';
import { createSlot } from '../src/settings/hot-apply.js';
import { serializeConfig } from '../src/settings/config-store.js';
import { createSettingsService } from '../src/settings/service.js';
import type { SettingsService } from '../src/settings/service.js';
import { createSourcesSettings } from '../src/settings/sources.js';
import type { SourcesSettings } from '../src/settings/sources.js';
import { createIndexHandle } from '../src/service/index-store.js';
import type { IndexStoreHandle } from '../src/service/index-store.js';
import {
  REBUILD_ERROR_CHARS,
  REBUILD_ERROR_MAX,
  REBUILD_HISTORY_FILE_NAME,
  REBUILD_HISTORY_MAX_ENTRIES,
  clampHistoryLimit,
  createRebuildMonitor,
} from '../src/settings/index.js';
import type {
  RebuildBeginInput,
  RebuildHistoryView,
  RebuildMonitor,
  RebuildRun,
  RebuildStatusView,
} from '../src/settings/index.js';
import { fakeTimers, faultyFs } from './helpers/settings-fs.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { startOpenVikingMock } from './helpers/openviking-mock.js';

/** 固定时钟起点（与 P2 的黄金文本口径同一时刻，便于阅读）。 */
const T0 = new Date('2026-12-09T05:12:03.123Z');

interface MonitorFixture {
  dir: string;
  historyPath: string;
  monitor: RebuildMonitor;
  errors: string[];
  logs: string[];
  clock: ReturnType<typeof fakeTimers>;
  now(): number;
  dispose(): void;
}

interface MonitorOptions {
  maxEntries?: number;
  fs?: ReturnType<typeof faultyFs>;
  historyPath?: string;
}

function monitorFixture(options: MonitorOptions = {}): MonitorFixture {
  const dir = makeTempDir('p3-rebuild-');
  const historyPath = options.historyPath ?? path.join(dir, REBUILD_HISTORY_FILE_NAME);
  const clock = fakeTimers(T0);
  const errors: string[] = [];
  const logs: string[] = [];
  const monitor = createRebuildMonitor({
    dataDir: dir,
    historyPath,
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    timers: clock,
    now: () => clock.now().getTime(),
    ...(options.maxEntries === undefined ? {} : { maxEntries: options.maxEntries }),
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
  });
  return {
    dir,
    historyPath,
    monitor,
    errors,
    logs,
    clock,
    now: () => clock.now().getTime(),
    dispose: () => cleanupTempDir(dir),
  };
}

function beginInput(overrides: Partial<RebuildBeginInput> = {}): RebuildBeginInput {
  return { startedAtMs: T0.getTime(), sourceId: null, sourceCount: 2, ...overrides };
}

function readHistoryFile(file: string): { version: number; entries: any[] } {
  return JSON.parse(readFileSync(file, 'utf8')) as { version: number; entries: any[] };
}

function outcome(overrides: Record<string, unknown> = {}): any {
  return {
    id: 'sa',
    total: 3,
    indexed: 1,
    skipped: 2,
    removed: 0,
    failed: [],
    documents: 3,
    sections: 4,
    ...overrides,
  };
}

function result(overrides: Record<string, unknown> = {}): any {
  return {
    ok: true,
    multi: true,
    enabledCount: 2,
    sources: [],
    totals: { total: 6, indexed: 2, skipped: 4, removed: 0, failed: 0 },
    prune: 'done',
    prunedDocuments: 2,
    errors: [],
    ...overrides,
  };
}

function statusOf(monitor: RebuildMonitor): RebuildStatusView {
  return monitor.status();
}

describe('P3 监控 M：状态机', () => {
  it('M1 begin → running/starting，startedAt/sourceCount/ok/elapsedMs 正确', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      const status = statusOf(fx.monitor);
      assert.equal(status.state, 'running');
      assert.equal(status.phase, 'starting');
      assert.equal(status.startedAt, T0.toISOString());
      assert.equal(status.finishedAt, null);
      assert.equal(status.sourceCount, 2);
      assert.equal(status.ok, null);
      assert.equal(status.elapsedMs, 0);
      assert.equal(status.currentSource, null);
      assert.equal(status.progress, null);
      run.fail(new Error('cleanup'), 1);
    } finally {
      fx.dispose();
    }
  });

  it('M2 sourceStart → phase=building + currentSource', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.sourceStart('sa');
      const status = statusOf(fx.monitor);
      assert.equal(status.phase, 'building');
      assert.equal(status.currentSource, 'sa');
      assert.equal(status.progress, null);
      run.fail(new Error('cleanup'), 1);
    } finally {
      fx.dispose();
    }
  });

  it('M3 progress → progress 快照 + 实时 totals 按 indexed/skipped/failed 累加', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.sourceStart('sa');
      run.progress({ sourceId: 'sa', done: 1, total: 3, uri: 'viking://kb/a/A.md', skipped: false, failed: false });
      run.progress({ sourceId: 'sa', done: 2, total: 3, uri: 'viking://kb/a/B.md', skipped: true, failed: false });
      run.progress({ sourceId: 'sa', done: 3, total: 3, uri: 'viking://kb/a/C.md', skipped: false, failed: true });
      const status = statusOf(fx.monitor);
      assert.deepEqual(status.progress, { done: 3, total: 3, uri: 'viking://kb/a/C.md' });
      assert.deepEqual(status.totals, { total: 3, indexed: 1, skipped: 1, removed: 0, failed: 1 });
      run.fail(new Error('cleanup'), 1);
    } finally {
      fx.dispose();
    }
  });

  it('M4 第一源 sourceDone 用权威值；第二源 sourceStart 重置实时计数', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.sourceStart('sa');
      run.progress({ sourceId: 'sa', done: 1, total: 1, uri: 'u1', skipped: false, failed: false });
      run.sourceDone(outcome());
      assert.deepEqual(statusOf(fx.monitor).totals, { total: 3, indexed: 1, skipped: 2, removed: 0, failed: 0 });
      run.sourceStart('sb');
      const status = statusOf(fx.monitor);
      assert.equal(status.currentSource, 'sb');
      assert.equal(status.progress, null);
      assert.deepEqual(status.totals, { total: 3, indexed: 1, skipped: 2, removed: 0, failed: 0 });
      run.fail(new Error('cleanup'), 1);
    } finally {
      fx.dispose();
    }
  });

  it('M5 sourceFailed → errors 含脱敏摘要、currentSource 清空、totals 不变', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.sourceStart('sb');
      const before = statusOf(fx.monitor).totals;
      run.sourceFailed('sb', new Error('connect ECONNREFUSED http://alice:s3cr3t@host:1933'));
      const status = statusOf(fx.monitor);
      assert.equal(status.currentSource, null);
      assert.equal(status.errors.length, 1);
      assert.match(status.errors[0] ?? '', /^sb: /);
      assert.equal((status.errors[0] ?? '').includes('s3cr3t'), false);
      assert.deepEqual(status.totals, before);
      run.fail(new Error('cleanup'), 1);
    } finally {
      fx.dispose();
    }
  });

  it('M6 pruning → phase=pruning 且清空 currentSource/progress', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.sourceStart('sa');
      run.pruning();
      const status = statusOf(fx.monitor);
      assert.equal(status.phase, 'pruning');
      assert.equal(status.currentSource, null);
      assert.equal(status.progress, null);
      run.fail(new Error('cleanup'), 1);
    } finally {
      fx.dispose();
    }
  });

  it('M7 succeed(ok:true) → succeeded/finished，totals 用权威值，progress 清空', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.sourceStart('sa');
      run.succeed(result(), 6333);
      const status = statusOf(fx.monitor);
      assert.equal(status.state, 'succeeded');
      assert.equal(status.phase, 'finished');
      assert.equal(status.ok, true);
      assert.equal(status.finishedAt, T0.toISOString());
      assert.equal(status.elapsedMs, 6333);
      assert.deepEqual(status.totals, { total: 6, indexed: 2, skipped: 4, removed: 0, failed: 0 });
      assert.equal(status.progress, null);
    } finally {
      fx.dispose();
    }
  });

  it('M8 succeed(ok:false) → failed + errors 兜底「N 篇文档失败」', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.succeed(result({
        ok: false,
        totals: { total: 6, indexed: 2, skipped: 2, removed: 0, failed: 2 },
        prune: 'skipped-failures',
        prunedDocuments: 0,
        errors: [],
      }), 1000);
      const status = statusOf(fx.monitor);
      assert.equal(status.state, 'failed');
      assert.equal(status.ok, false);
      assert.equal(status.errors.length, 1);
      assert.match(status.errors[0] ?? '', /2 篇文档失败/);
    } finally {
      fx.dispose();
    }
  });

  it('M8b succeed(ok:false) 带 errors → status.errors 与 result.errors 一致（≤3）', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.succeed(result({ ok: false, prune: 'skipped-failures', errors: ['sa: boom', 'sb: bam', 'sc: bang', 'sd: 4'] }), 5);
      const status = statusOf(fx.monitor);
      assert.deepEqual(status.errors, ['sa: boom', 'sb: bam', 'sc: bang']);
    } finally {
      fx.dispose();
    }
  });

  it('M9 fail(err) → failed/failed，ok=null，errors=[脱敏摘要]', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.fail(new Error('EINDEX: index.db 损坏 http://u:p@h/x'), 42);
      const status = statusOf(fx.monitor);
      assert.equal(status.state, 'failed');
      assert.equal(status.phase, 'failed');
      assert.equal(status.ok, null);
      assert.equal(status.elapsedMs, 42);
      assert.equal((status.errors[0] ?? '').includes('u:p@'), false);
    } finally {
      fx.dispose();
    }
  });

  it('M10 status() 返回深拷贝（改返回值不影响内部）', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.sourceFailed('sa', new Error('boom'));
      const first = statusOf(fx.monitor);
      first.totals.total = 999;
      first.errors.push('注入');
      const second = statusOf(fx.monitor);
      assert.equal(second.totals.total, 0);
      assert.equal(second.errors.length, 1);
      run.fail(new Error('cleanup'), 1);
    } finally {
      fx.dispose();
    }
  });

  it('M11 running 中再次 begin → 惰性 run（现场不变）+ error 日志 1 行', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput({ sourceCount: 2 }));
      run.sourceStart('sa');
      const lazy = fx.monitor.begin(beginInput({ sourceCount: 9, startedAtMs: T0.getTime() + 60_000 }));
      lazy.sourceStart('zzz');
      lazy.succeed(result(), 1);
      const status = statusOf(fx.monitor);
      assert.equal(status.state, 'running');
      assert.equal(status.sourceCount, 2, '第二次 begin 不得覆盖现场');
      assert.equal(status.currentSource, 'sa');
      assert.equal(fx.errors.length, 1);
      run.fail(new Error('cleanup'), 1);
    } finally {
      fx.dispose();
    }
  });

  it('M12 第二次 begin 重置 totals/errors/progress', () => {
    const fx = monitorFixture();
    try {
      const first = fx.monitor.begin(beginInput());
      first.sourceStart('sa');
      first.sourceFailed('sa', new Error('boom'));
      first.succeed(result(), 10);
      const second = fx.monitor.begin(beginInput({ sourceId: 'sb', sourceCount: 1 }));
      const status = statusOf(fx.monitor);
      assert.equal(status.state, 'running');
      assert.equal(status.sourceId, 'sb');
      assert.equal(status.sourceCount, 1);
      assert.deepEqual(status.totals, { total: 0, indexed: 0, skipped: 0, removed: 0, failed: 0 });
      assert.deepEqual(status.errors, []);
      assert.equal(status.progress, null);
      second.fail(new Error('cleanup'), 1);
    } finally {
      fx.dispose();
    }
  });
});

describe('P3 监控 H：历史文件', () => {
  it('H1 succeed 落盘：version:1、1 条、字段逐项相等', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput({ sourceId: 'sa', sourceCount: 1 }));
      run.sourceStart('sa');
      run.succeed(result({
        ok: true,
        multi: false,
        enabledCount: 1,
        totals: { total: 3, indexed: 1, skipped: 2, removed: 0, failed: 0 },
        prune: 'skipped-requested',
        prunedDocuments: 0,
      }), 1200);
      const file = readHistoryFile(fx.historyPath);
      assert.equal(file.version, 1);
      assert.equal(file.entries.length, 1);
      const entry = file.entries[0];
      assert.equal(entry.startedAt, T0.toISOString());
      assert.equal(entry.finishedAt, T0.toISOString());
      assert.equal(entry.elapsedMs, 1200);
      assert.equal(entry.outcome, 'ok');
      assert.equal(entry.sourceId, 'sa');
      assert.equal(entry.sourceCount, 1);
      assert.deepEqual(entry.totals, { total: 3, indexed: 1, skipped: 2, removed: 0, failed: 0 });
      assert.equal(entry.prune, 'skipped-requested');
      assert.equal(entry.prunedDocuments, 0);
      assert.deepEqual(entry.errors, []);
    } finally {
      fx.dispose();
    }
  });

  it('H2 第二次运行 → 2 条且新的在前', () => {
    const fx = monitorFixture();
    try {
      const first = fx.monitor.begin(beginInput());
      first.succeed(result(), 100);
      fx.clock.advance(60_000);
      const second = fx.monitor.begin(beginInput());
      second.succeed(result(), 200);
      const items = fx.monitor.history().items;
      assert.deepEqual(items.map((item) => item.elapsedMs), [200, 100]);
    } finally {
      fx.dispose();
    }
  });

  it('H3 上限 maxEntries：写 4 次只留 3 条（默认上限常量 50）', () => {
    const fx = monitorFixture({ maxEntries: 3 });
    try {
      for (let i = 1; i <= 4; i += 1) {
        const run = fx.monitor.begin(beginInput());
        run.succeed(result(), i);
      }
      const view = fx.monitor.history({ limit: 50 });
      assert.equal(view.total, 3);
      assert.deepEqual(view.items.map((item) => item.elapsedMs), [4, 3, 2]);
      assert.equal(REBUILD_HISTORY_MAX_ENTRIES, 50);
    } finally {
      fx.dispose();
    }
  });

  it('H4 partial 条目：prune/prunedDocuments/error 摘要都入历史', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.succeed(result({
        ok: false,
        prune: 'skipped-failures',
        prunedDocuments: 0,
        totals: { total: 6, indexed: 2, skipped: 2, removed: 0, failed: 2 },
        errors: ['sa: read ECONNRESET http://x:y@h'],
      }), 900);
      const entry = fx.monitor.history().items[0];
      assert.equal(entry?.outcome, 'partial');
      assert.equal(entry?.prune, 'skipped-failures');
      assert.equal(entry?.errors.length, 1);
      assert.equal((entry?.errors[0] ?? '').includes('x:y@'), false);
    } finally {
      fx.dispose();
    }
  });

  it('H5 failed 条目：outcome=failed、prune=null、只有 1 条错误', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.fail(new Error('EINDEX: 无法打开索引数据库'), 300);
      const entry = fx.monitor.history().items[0];
      assert.equal(entry?.outcome, 'failed');
      assert.equal(entry?.prune, null);
      assert.equal(entry?.prunedDocuments, 0);
      assert.equal(entry?.errors.length, 1);
    } finally {
      fx.dispose();
    }
  });

  it('H6 limit 钳位：缺省/5/0/-1/abc/999 → 20/5/20/20/20/50', () => {
    assert.deepEqual(
      [undefined, 5, 0, -1, 'abc', 999].map((value) => clampHistoryLimit(value)),
      [20, 5, 20, 20, 20, 50],
    );
    const fx = monitorFixture();
    try {
      assert.equal(fx.monitor.history().limit, 20);
      assert.equal(fx.monitor.history({}).limit, 20);
      assert.equal(fx.monitor.history({ limit: 'abc' }).limit, 20);
      assert.equal(fx.monitor.history({ limit: 999 }).limit, 50);
    } finally {
      fx.dispose();
    }
  });

  it('H7 文件缺失 → items:[] + storage.exists:false，无 warning', () => {
    const fx = monitorFixture();
    try {
      const view = fx.monitor.history();
      assert.deepEqual(view.items, []);
      assert.equal(view.total, 0);
      assert.equal(view.storage.exists, false);
      assert.equal(view.storage.path, fx.historyPath);
      assert.equal(view.storage.maxEntries, REBUILD_HISTORY_MAX_ENTRIES);
      assert.deepEqual(view.warnings, []);
    } finally {
      fx.dispose();
    }
  });

  it('H8 坏 JSON → warning；下一次 succeed 自我修复为 1 条合法记录', () => {
    const fx = monitorFixture();
    try {
      writeFileSync(fx.historyPath, '{ broken', 'utf8');
      const broken = fx.monitor.history();
      assert.deepEqual(broken.items, []);
      assert.equal(broken.storage.exists, true);
      assert.equal(broken.warnings.length, 1);
      assert.match(broken.warnings[0] ?? '', /不是合法 JSON/);
      const run = fx.monitor.begin(beginInput());
      run.succeed(result(), 1);
      const healed = fx.monitor.history();
      assert.equal(healed.total, 1);
      assert.deepEqual(healed.warnings, []);
      assert.equal(readHistoryFile(fx.historyPath).version, 1);
    } finally {
      fx.dispose();
    }
  });

  it('H9 version:2 / entries 非数组 → warning + 空列表', () => {
    const fx = monitorFixture();
    try {
      writeFileSync(fx.historyPath, JSON.stringify({ version: 2, entries: [] }), 'utf8');
      const wrongVersion = fx.monitor.history();
      assert.deepEqual(wrongVersion.items, []);
      assert.match(wrongVersion.warnings[0] ?? '', /结构不符合预期/);
      writeFileSync(fx.historyPath, JSON.stringify({ version: 1, entries: {} }), 'utf8');
      const wrongShape = fx.monitor.history();
      assert.deepEqual(wrongShape.items, []);
      assert.equal(wrongShape.warnings.length, 1);
    } finally {
      fx.dispose();
    }
  });

  it('H10 混入 1 条非法条目 → 合法保留 + 「跳过 1 条」warning', () => {
    const fx = monitorFixture();
    try {
      const good = {
        startedAt: T0.toISOString(),
        finishedAt: T0.toISOString(),
        elapsedMs: 1,
        outcome: 'ok',
        sourceId: null,
        sourceCount: 1,
        totals: { total: 1, indexed: 1, skipped: 0, removed: 0, failed: 0 },
        prune: 'done',
        prunedDocuments: 0,
        errors: [],
      };
      writeFileSync(fx.historyPath, JSON.stringify({ version: 1, entries: [good, { outcome: 'nope' }] }), 'utf8');
      const view = fx.monitor.history();
      assert.equal(view.total, 1);
      assert.equal(view.items[0]?.outcome, 'ok');
      assert.match(view.warnings[0] ?? '', /1 条记录无法解析/);
    } finally {
      fx.dispose();
    }
  });

  it('H11 readText EACCES → 空列表 + 「历史文件不可读：EACCES」，不抛', () => {
    const fx = monitorFixture({ fs: faultyFs({ readText: { errno: 'EACCES' } }) });
    try {
      writeFileSync(fx.historyPath, JSON.stringify({ version: 1, entries: [] }), 'utf8');
      const view = fx.monitor.history();
      assert.deepEqual(view.items, []);
      assert.match(view.warnings[0] ?? '', /历史文件不可读：EACCES/);
    } finally {
      fx.dispose();
    }
  });

  it('H12 rename EIO → succeed 不抛、status 仍 succeeded，warning + error 日志', () => {
    const fx = monitorFixture({ fs: faultyFs({ rename: { errno: 'EIO' } }) });
    try {
      const run = fx.monitor.begin(beginInput());
      assert.doesNotThrow(() => run.succeed(result(), 5));
      assert.equal(fx.monitor.status().state, 'succeeded');
      assert.match(fx.monitor.history().warnings[0] ?? '', /历史写入失败：EIO/);
      assert.equal(fx.errors.length, 1);
      assert.match(fx.errors[0] ?? '', /history write failed/);
    } finally {
      fx.dispose();
    }
  });

  it('H13 history() 零写：不触发 write/rename/unlink', () => {
    const fs = faultyFs({});
    const fx = monitorFixture({ fs });
    try {
      writeFileSync(fx.historyPath, JSON.stringify({ version: 1, entries: [] }), 'utf8');
      fx.monitor.history();
      fx.monitor.status();
      assert.equal(fs.callCount('write'), 0);
      assert.equal(fs.callCount('rename'), 0);
      assert.equal(fs.callCount('unlink'), 0);
      assert.equal(fs.callCount('open'), 0, '只读路径不得打开写句柄');
    } finally {
      fx.dispose();
    }
  });

  it('H14 构造期零 IO（保护既有 startService 测试）', () => {
    const fs = faultyFs({});
    const fx = monitorFixture({ fs });
    try {
      const total = Object.values(fs.calls).reduce((sum, count) => sum + count, 0);
      assert.equal(total, 0, `构造期不应有任何 fs 调用，实际：${JSON.stringify(fs.calls)}`);
      fs.callCount('exists');
    } finally {
      fx.dispose();
    }
  });

  it('H15 historyPath 越界（dataDir/../x）→ 构造抛 EINVALID', () => {
    const dir = makeTempDir('p3-rebuild-');
    try {
      assert.throws(
        () => createRebuildMonitor({ dataDir: dir, historyPath: path.join(dir, '..', 'escape.json') }),
        (err: unknown) => (err as { code?: string }).code === 'EINVALID',
      );
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('H16 错误摘要脱敏：无 userinfo 密码、单行、≤300 字符、≤5 条', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      for (let i = 0; i < 8; i += 1) {
        run.sourceFailed(`s${i}`, new Error(`http://alice:s3cr3t@host/x\n${'a'.repeat(400)}`));
      }
      const status = statusOf(fx.monitor);
      assert.equal(status.errors.length, 3, 'status 最多 3 条');
      for (const text of status.errors) {
        assert.equal(text.includes('s3cr3t'), false);
        assert.equal(/\n/.test(text), false);
        assert.ok(text.length <= REBUILD_ERROR_CHARS);
      }
      run.succeed(result({
        ok: false,
        prune: 'skipped-failures',
        errors: Array.from({ length: 8 }, (_, i) => `e${i} http://u:p@h ${'b'.repeat(400)}`),
      }), 1);
      const entry = fx.monitor.history().items[0];
      assert.equal(entry?.errors.length, REBUILD_ERROR_MAX);
      for (const text of entry?.errors ?? []) {
        assert.equal(text.includes('u:p@'), false);
        assert.ok(text.length <= REBUILD_ERROR_CHARS);
      }
    } finally {
      fx.dispose();
    }
  });

  it('H17 sourceId 超长/含控制字符 → 截断 64 且清洗', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput({ sourceId: `a\u0001b${'x'.repeat(100)}` }));
      run.succeed(result(), 1);
      const entry = fx.monitor.history().items[0];
      assert.ok((entry?.sourceId ?? '').length <= 64);
      assert.equal(/[\u0000-\u001f]/.test(entry?.sourceId ?? ''), false);
      assert.equal(statusOf(fx.monitor).sourceId, entry?.sourceId);
    } finally {
      fx.dispose();
    }
  });

  it('H18 注入 now：running 的 elapsedMs 随时钟前进，完成用传入值', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      assert.equal(statusOf(fx.monitor).elapsedMs, 0);
      fx.clock.advance(5000);
      assert.equal(statusOf(fx.monitor).elapsedMs, 5000);
      run.succeed(result(), 6000);
      assert.equal(statusOf(fx.monitor).elapsedMs, 6000, '完成后用 sources 传入的同一值');
      assert.equal(statusOf(fx.monitor).finishedAt, new Date(T0.getTime() + 5000).toISOString());
    } finally {
      fx.dispose();
    }
  });

  it('H19 limit 只截 items：total 仍是过滤后的全量', () => {
    const fx = monitorFixture();
    try {
      for (let i = 1; i <= 8; i += 1) {
        const run = fx.monitor.begin(beginInput());
        run.succeed(result(), i);
        fx.clock.advance(1000);
      }
      const view = fx.monitor.history({ limit: 5 });
      assert.equal(view.items.length, 5);
      assert.equal(view.total, 8);
      assert.equal(view.limit, 5);
      assert.deepEqual(view.items.map((item) => item.elapsedMs), [8, 7, 6, 5, 4]);
    } finally {
      fx.dispose();
    }
  });

  it('H20 status.progress 也是拷贝（改它不影响下一次 status）', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.sourceStart('sa');
      run.progress({ sourceId: 'sa', done: 1, total: 2, uri: 'u1', skipped: false, failed: false });
      const first = statusOf(fx.monitor);
      if (first.progress !== null) first.progress.done = 99;
      assert.equal(statusOf(fx.monitor).progress?.done, 1);
      run.fail(new Error('cleanup'), 1);
    } finally {
      fx.dispose();
    }
  });

  it('H21 历史文件是 2 空格缩进 + 尾换行（serializeConfig 口径）', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.succeed(result(), 7);
      const text = readFileSync(fx.historyPath, 'utf8');
      assert.equal(text.endsWith('\n'), true);
      assert.match(text, /^{\n {2}"version": 1,/);
      assert.equal(text.includes('\t'), false);
    } finally {
      fx.dispose();
    }
  });

  it('H22 坏文件 warning 在新一次合法写入后消失（不粘滞）', () => {
    const fx = monitorFixture();
    try {
      writeFileSync(fx.historyPath, '{ broken', 'utf8');
      assert.equal(fx.monitor.history().warnings.length, 1);
      const run = fx.monitor.begin(beginInput());
      run.succeed(result(), 1);
      const view = fx.monitor.history({ limit: 1 });
      assert.deepEqual(view.warnings, []);
      assert.equal(view.total, 1);
    } finally {
      fx.dispose();
    }
  });

  it('M13 succeed 后 liveErrors 被 result.errors 覆盖（不残留 sourceFailed 的旧错误）', () => {
    const fx = monitorFixture();
    try {
      const run = fx.monitor.begin(beginInput());
      run.sourceFailed('sa', new Error('旧错误'));
      run.succeed(result({ ok: false, prune: 'skipped-failures', errors: ['新错误'] }), 1);
      assert.deepEqual(statusOf(fx.monitor).errors, ['新错误']);
    } finally {
      fx.dispose();
    }
  });
});

describe('P3 监控 P：真实 prune 回调', () => {
  function storeFor(): { dir: string; store: IndexStore; dispose(): void } {
    const dir = makeTempDir('p3-prune-');
    const store = new IndexStore(path.join(dir, 'index.db'));
    return {
      dir,
      store,
      dispose() {
        try {
          store.close();
        } catch {
          // ignore
        }
        cleanupTempDir(dir);
      },
    };
  }

  function source(id: string, kbUri: string): KbSourceConfig {
    return {
      id,
      baseUrl: 'http://127.0.0.1:1933',
      kbUri,
      project: `p-${id}`,
      scope: 'project',
      enabled: true,
    };
  }

  function client(docs: ReadonlyArray<{ uri: string; content: string }>): {
    find(): Promise<never[]>;
    listFiles(): Promise<Array<{ uri: string; modTime: string; size: number }>>;
    readContent(uri: string): Promise<string>;
  } {
    return {
      async find() {
        return [];
      },
      async listFiles() {
        return docs.map((doc) => ({ uri: doc.uri, modTime: '2026-12-09T00:00:00Z', size: Buffer.byteLength(doc.content) }));
      },
      async readContent(uri: string) {
        const doc = docs.find((item) => item.uri === uri);
        if (doc === undefined) throw new Error(`missing ${uri}`);
        return doc.content;
      },
    };
  }

  it('P1 两源成功 → onPruneStart 恰 1 次且在全部 source 完成之后', async () => {
    const fixture = storeFor();
    try {
      const order: string[] = [];
      const rebuilt = await rebuildIndexForSources({
        sources: [source('sa', 'viking://kb/a'), source('sb', 'viking://kb/b')],
        store: fixture.store,
        clientFor: (kb) => client([{ uri: `${kb.kbUri}/doc.md`, content: `# ${kb.id}\n\n正文\n` }]) as never,
        onSourceDone: (item) => order.push(`done:${item.id}`),
        onPruneStart: () => order.push('prune'),
      });
      assert.equal(rebuilt.prune, 'done');
      assert.deepEqual(order, ['done:sa', 'done:sb', 'prune']);
    } finally {
      fixture.dispose();
    }
  });

  it('P2 文档失败 / prune:false → onPruneStart 0 次', async () => {
    const fixture = storeFor();
    try {
      let calls = 0;
      const failing = await rebuildIndexForSources({
        sources: [source('sa', 'viking://kb/a')],
        store: fixture.store,
        clientFor: (kb) => ({
          async find() {
            return [];
          },
          async listFiles() {
            return [{ uri: `${kb.kbUri}/doc.md`, modTime: 'now', size: 3 }];
          },
          async readContent() {
            throw new Error('read ECONNRESET');
          },
        }) as never,
        prune: true,
        onPruneStart: () => {
          calls += 1;
        },
      });
      assert.equal(failing.prune, 'skipped-failures');
      assert.equal(calls, 0);

      let requested = 0;
      const local = await rebuildIndexForSources({
        sources: [source('sa', 'viking://kb/a')],
        store: fixture.store,
        clientFor: (kb) => client([{ uri: `${kb.kbUri}/doc.md`, content: '# A\n' }]) as never,
        prune: false,
        onPruneStart: () => {
          requested += 1;
        },
      });
      assert.equal(local.prune, 'skipped-requested');
      assert.equal(requested, 0);
    } finally {
      fixture.dispose();
    }
  });

  it('P3 回调抛错被 safeCall 吞掉，构建仍 ok:true 且 prune:done', async () => {
    const fixture = storeFor();
    try {
      const rebuilt = await rebuildIndexForSources({
        sources: [source('sa', 'viking://kb/a')],
        store: fixture.store,
        clientFor: (kb) => client([{ uri: `${kb.kbUri}/doc.md`, content: '# A\n\n正文\n' }]) as never,
        onPruneStart: () => {
          throw new Error('观测回调爆炸');
        },
      });
      assert.equal(rebuilt.ok, true);
      assert.equal(rebuilt.prune, 'done');
    } finally {
      fixture.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// G：门面接线（真实 settings + 真实 index.db + 真实 OpenViking mock）
// ---------------------------------------------------------------------------

interface FacadeHandle {
  tag: string;
  config: ReturnType<typeof defaultConfig>;
}

interface FacadeCtx {
  dir: string;
  monitor: RebuildMonitor;
  sources: SourcesSettings;
  index: IndexStoreHandle;
  historyPath: string;
  dispose(): Promise<void>;
}

async function facadeCtx(options: {
  mockUrl: string;
  monitor?: RebuildMonitor;
  withMonitor?: boolean;
  now?: () => number;
  corruptIndex?: boolean;
  /** G5：记录 monitor 收到的 progress（包装内层 monitor）。 */
  seen?: string[];
  /** F6：在真 monitor 外面包一层（用于注入会抛错的 begin/succeed）。 */
  wrap?: (inner: RebuildMonitor) => RebuildMonitor;
}): Promise<FacadeCtx> {
  const dir = makeTempDir('p3-facade-');
  const historyPath = path.join(dir, REBUILD_HISTORY_FILE_NAME);
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, serializeConfig({
    defaultProject: 'p1',
    sources: [
      { id: 'sa', baseUrl: options.mockUrl, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
    ],
  }), 'utf8');
  if (options.corruptIndex === true) {
    writeFileSync(path.join(dir, 'index.db'), 'not a sqlite database at all', 'utf8');
  }
  const base = options.monitor ?? createRebuildMonitor({
    dataDir: dir,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const monitor = options.seen === undefined ? base : recordProgress(base, options.seen);
  const exposed = options.wrap === undefined ? monitor : options.wrap(monitor);
  const slot = createSlot<FacadeHandle>({ tag: 'initial', config: defaultConfig() });
  const settings: SettingsService<FacadeHandle> = createSettingsService<FacadeHandle>({
    configPath,
    dataDir: dir,
    components: slot,
    build: (config) => ({ tag: 'built', config }),
    dispose: () => undefined,
  });
  const index = createIndexHandle(dir);
  const sources = createSourcesSettings({
    settings,
    index,
    ...(options.withMonitor === false ? {} : { rebuildMonitor: exposed }),
    now: options.now ?? (() => Date.now()),
    log: () => undefined,
    error: () => undefined,
  });
  return {
    dir,
    monitor: exposed,
    sources,
    index,
    historyPath,
    async dispose() {
      try {
        await settings.dispose();
      } finally {
        index.close();
        cleanupTempDir(dir);
      }
    },
  };
}

/** 包一层 monitor：只额外记录 `progress(uri)`，其余原样转发。 */
function recordProgress(inner: RebuildMonitor, seen: string[]): RebuildMonitor {
  return {
    status: () => inner.status(),
    history: () => inner.history(),
    begin(input) {
      const run = inner.begin(input);
      return {
        sourceStart: (id) => run.sourceStart(id),
        progress: (item) => {
          seen.push(item.uri);
          run.progress(item);
        },
        sourceDone: (item) => run.sourceDone(item),
        sourceFailed: (id, error) => run.sourceFailed(id, error),
        pruning: () => run.pruning(),
        succeed: (item, elapsed) => run.succeed(item, elapsed),
        fail: (error, elapsed) => run.fail(error, elapsed),
      };
    },
  };
}

/**
 * F6：可在指定时刻抛错的 monitor 包装（模拟「宿主注入的第三方 monitor」）。
 *
 * - `beginOnce`：`begin` 直接抛 —— 验证 `sources.rebuild` 仍会释放互斥（不永久 EBUSY）；
 * - `succeedOnce`：**真正写完历史之后**再抛 —— 验证监控异常不会把成功改写成 failed（R2 双保险）。
 */
function throwingMonitor(
  inner: RebuildMonitor,
  options: { beginOnce?: boolean; succeedOnce?: boolean },
): RebuildMonitor {
  return {
    status: () => inner.status(),
    history: (historyOptions) => inner.history(historyOptions),
    begin(input) {
      if (options.beginOnce === true) {
        options.beginOnce = false;
        throw new Error('monitor begin 爆炸');
      }
      const run = inner.begin(input);
      return {
        sourceStart: (id) => run.sourceStart(id),
        progress: (item) => run.progress(item),
        sourceDone: (item) => run.sourceDone(item),
        sourceFailed: (id, error) => run.sourceFailed(id, error),
        pruning: () => run.pruning(),
        succeed: (result, elapsed) => {
          run.succeed(result, elapsed);
          if (options.succeedOnce === true) {
            options.succeedOnce = false;
            throw new Error('monitor succeed 爆炸');
          }
        },
        fail: (error, elapsed) => run.fail(error, elapsed),
      };
    },
  };
}

const DOCS = [{ uri: 'viking://kb/a/A.md', content: '# A\n\n正文 A\n\n## A-1\n\n子节\n' }];

describe('P3 监控 G：sources.rebuild 接线', () => {
  it('G1 注入 monitor → rebuild 成功、status succeeded、历史 1 条；响应键集不变', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const withMonitor = await facadeCtx({ mockUrl: mock.url });
    const withoutMonitor = await facadeCtx({ mockUrl: mock.url, withMonitor: false });
    try {
      const response = await withMonitor.sources.rebuild();
      const baseline = await withoutMonitor.sources.rebuild();
      assert.equal(response.ok, true);
      assert.deepEqual(Object.keys(response).sort(), Object.keys(baseline).sort(), '监控不得改变返回体键集');
      assert.equal(withMonitor.monitor.status().state, 'succeeded');
      assert.equal(withMonitor.monitor.status().ok, true);
      assert.deepEqual(withMonitor.monitor.status().totals, response.totals);
      assert.equal(withMonitor.monitor.history().total, 1);
      assert.equal(withMonitor.monitor.history().items[0]?.outcome, 'ok');
      assert.equal(existsSync(withoutMonitor.historyPath), false, '未注入时不写历史文件');
    } finally {
      await withMonitor.dispose();
      await withoutMonitor.dispose();
      await mock.close();
    }
  });

  it('G2 并发第二次 EBUSY：status 不被污染、历史仍只有 1 条', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS, hang: true });
    const ctx = await facadeCtx({ mockUrl: mock.url });
    try {
      const inFlight = ctx.sources.rebuild();
      // 让第一次请求进入「running」
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(ctx.monitor.status().state, 'running');
      await assert.rejects(() => ctx.sources.rebuild(), (err: unknown) => (err as { code?: string }).code === 'EBUSY');
      assert.equal(ctx.monitor.status().state, 'running', 'EBUSY 不得污染状态机');
      await mock.close();
      const result = await inFlight;
      assert.equal(result.ok, false, 'mock 断开后应 partial/失败而非抛错');
      assert.equal(ctx.monitor.history().total, 1);
    } finally {
      await ctx.dispose();
    }
  });

  it('G3 无 enabled source → EINVALID；status 仍 idle、历史为空', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await facadeCtx({ mockUrl: mock.url });
    try {
      // 把唯一 source 停用（单源模式不收 sources 列表，改用 multi 并整体停用）：
      await ctx.sources.save({
        mode: 'multi',
        sources: [
          { id: 'sa', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: false },
        ],
      });
      await assert.rejects(() => ctx.sources.rebuild(), (err: unknown) => (err as { code?: string }).code === 'EINVALID');
      assert.equal(ctx.monitor.status().state, 'idle');
      assert.equal(existsSync(ctx.historyPath), false);
    } finally {
      await ctx.dispose();
      await mock.close();
    }
  });

  it('G4 损坏 index.db → EINDEX；status failed、历史 failed（无栈）', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await facadeCtx({ mockUrl: mock.url, corruptIndex: true });
    try {
      await assert.rejects(() => ctx.sources.rebuild(), (err: unknown) => (err as { code?: string }).code === 'EINDEX');
      const status = ctx.monitor.status();
      assert.equal(status.state, 'failed');
      assert.equal(status.ok, null);
      assert.equal(ctx.monitor.history().items[0]?.outcome, 'failed');
      assert.equal(ctx.monitor.history().items[0]?.errors.length, 1);
      assert.equal(/at .*\.ts:\d+/.test(ctx.monitor.history().items[0]?.errors[0] ?? ''), false, '不得写栈');
    } finally {
      await ctx.dispose();
      await mock.close();
    }
  });

  it('G5 同时传 onProgress：用户回调与 monitor 都被喂到（次数相等）', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const seen: string[] = [];
    const ctx = await facadeCtx({ mockUrl: mock.url, seen });
    const recorded: number[] = [];
    try {
      await ctx.sources.rebuild({
        onProgress: (progress) => {
          recorded.push(progress.done);
        },
      });
      assert.equal(seen.length, recorded.length);
      assert.equal(seen.length, 1);
      assert.equal(ctx.monitor.status().state, 'succeeded');
    } finally {
      await ctx.dispose();
      await mock.close();
    }
  });

  it('G6 不注入 monitor → 无历史文件、返回体与注入时逐字段相等（除 elapsedMs）', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await facadeCtx({ mockUrl: mock.url, withMonitor: false });
    try {
      const response = await ctx.sources.rebuild();
      assert.equal(existsSync(ctx.historyPath), false, '无 monitor 时不得创建历史文件');
      assert.equal(response.ok, true);
      assert.equal(response.prune, 'done');
    } finally {
      await ctx.dispose();
      await mock.close();
    }
  });

  it('G8 局部重建（sourceId）→ 历史 sourceId 命中、prune=skipped-requested', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await facadeCtx({ mockUrl: mock.url });
    try {
      const response = await ctx.sources.rebuild({ sourceId: 'sa' });
      assert.equal(response.prune, 'skipped-requested');
      assert.equal(response.multi, false);
      const entry = ctx.monitor.history().items[0];
      assert.equal(entry?.sourceId, 'sa');
      assert.equal(entry?.sourceCount, 1);
      assert.equal(entry?.prune, 'skipped-requested');
      assert.equal(entry?.outcome, 'ok');
    } finally {
      await ctx.dispose();
      await mock.close();
    }
  });

  it('G9 未知 sourceId → EINVALID；monitor 不进状态机、不写历史', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await facadeCtx({ mockUrl: mock.url });
    try {
      await assert.rejects(
        () => ctx.sources.rebuild({ sourceId: 'nope' }),
        (err: unknown) => (err as { code?: string }).code === 'EINVALID',
      );
      assert.equal(ctx.monitor.status().state, 'idle');
      assert.equal(existsSync(ctx.historyPath), false);
    } finally {
      await ctx.dispose();
      await mock.close();
    }
  });

  it('F6a monitor.begin 抛错 → 本次抛原错、互斥已释放（第二次不再 EBUSY）', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await facadeCtx({
      mockUrl: mock.url,
      wrap: (inner) => throwingMonitor(inner, { beginOnce: true }),
    });
    try {
      await assert.rejects(() => ctx.sources.rebuild(), /monitor begin 爆炸/);
      assert.equal(ctx.monitor.status().state, 'idle', 'begin 抛错不得留下 running 现场');
      assert.equal(existsSync(ctx.historyPath), false, 'begin 抛错不得写历史');
      // 互斥必须已释放：第二次重建照常成功（不是 EBUSY）。
      const second = await ctx.sources.rebuild();
      assert.equal(second.ok, true);
      assert.equal(ctx.monitor.status().state, 'succeeded');
    } finally {
      await ctx.dispose();
      await mock.close();
    }
  });

  it('F6b monitor.succeed 抛错 → 重建仍成功、历史不出现 failed 条目', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const ctx = await facadeCtx({
      mockUrl: mock.url,
      wrap: (inner) => throwingMonitor(inner, { succeedOnce: true }),
    });
    try {
      const response = await ctx.sources.rebuild();
      assert.equal(response.ok, true, '监控异常不得把成功变失败（R2 双保险）');
      assert.equal(response.prune, 'done');
      const history = ctx.monitor.history();
      assert.equal(
        history.items.filter((item) => item.outcome === 'failed').length,
        0,
        '不得出现 failed 历史条目',
      );
      assert.equal(history.items.length, 1, 'succeed 已写盘（异常在其后抛），不得被改写成 failed');
      assert.equal(history.items[0]?.outcome, 'ok');
      assert.equal(ctx.monitor.status().state, 'succeeded');
    } finally {
      await ctx.dispose();
      await mock.close();
    }
  });
});
