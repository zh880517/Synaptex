/**
 * T4 L 系列：`cli index` 迁移到 `rebuildIndexForSources` 后**输出逐字不变**（四态 golden）。
 *
 * 为什么用真实 spawn：这是行为回归，不是内部单测 —— 迁移前后的比较基准是
 * `.tmp/m2/reports/t4-plan.md` 附录 A.2 抓到的真实进程输出（单源首跑/单源增量/多源/失败）。
 * mock OpenViking 跑在本进程（`127.0.0.1:0`），CLI 作为**异步子进程**运行（spawnSync 会阻塞事件循环，
 * 导致 mock 无法响应 —— 探针阶段踩过）。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { startOpenVikingMock } from './helpers/openviking-mock.js';

const CLI_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'cli.js');

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: readonly string[], home: string): Promise<CliRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: WORKSPACE_ROOT,
      env: { ...process.env, SYNAPTEX_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      resolve({ code: -1, stdout, stderr: `${stderr}${String(err)}` });
    });
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

/** 归一化：CRLF → LF、数据目录 → `<HOME>`、去掉结尾换行（逐字比较的行数组来源）。 */
function normalize(text: string, home: string): string {
  return text.replace(/\r\n/g, '\n').split(home).join('<HOME>').replace(/\n$/, '');
}

function writeConfig(home: string, config: Record<string, unknown>): void {
  writeFileSync(path.join(home, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

const DOC_A = '# A 标题\n\n正文 A\n\n## A-1\n\n子节 A1\n';
const DOC_B = '# B 标题\n\n正文 B\n';

describe('cli index：单源输出 golden（逐字）', () => {
  it('L1 单源首跑：索引文件/KB/进度/聚合行，exit 0', async () => {
    const mock = await startOpenVikingMock({ docs: [{ uri: 'viking://kb/a/A.md', content: DOC_A }] });
    const home = makeTempDir('t4-cli-single-');
    try {
      writeConfig(home, { openviking: { baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'mltrunk' } });
      const run = await runCli(['index'], home);
      assert.equal(run.code, 0, run.stderr);
      assert.deepEqual(normalize(run.stdout, home).split('\n'), [
        `索引文件: <HOME>${path.sep}index.db`,
        'KB: viking://kb/a',
        '[1/1] indexed viking://kb/a/A.md',
        '索引完成: total=1 indexed=1 skipped=0 removed=0 failed=0 documents=1 sections=2',
      ]);
      assert.equal(normalize(run.stderr, home), '');
    } finally {
      cleanupTempDir(home);
      await mock.close();
    }
  });

  it('L2 单源增量：skip + indexed=0 skipped=1', async () => {
    const mock = await startOpenVikingMock({ docs: [{ uri: 'viking://kb/a/A.md', content: DOC_A }] });
    const home = makeTempDir('t4-cli-single-inc-');
    try {
      writeConfig(home, { openviking: { baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'mltrunk' } });
      assert.equal((await runCli(['index'], home)).code, 0);
      const second = await runCli(['index'], home);
      assert.equal(second.code, 0, second.stderr);
      assert.deepEqual(normalize(second.stdout, home).split('\n'), [
        `索引文件: <HOME>${path.sep}index.db`,
        'KB: viking://kb/a',
        '[1/1] skip viking://kb/a/A.md',
        '索引完成: total=1 indexed=0 skipped=1 removed=0 failed=0 documents=1 sections=2',
      ]);
    } finally {
      cleanupTempDir(home);
      await mock.close();
    }
  });
});

describe('cli index：多源输出 golden（逐字）', () => {
  it('L3 多源首跑：sources 头 + 每源开始/进度/完成 + 清理行，exit 0', async () => {
    const mock = await startOpenVikingMock({
      docs: [
        { uri: 'viking://kb/a/A.md', content: DOC_A },
        { uri: 'viking://kb/b/B.md', content: DOC_B },
      ],
    });
    const home = makeTempDir('t4-cli-multi-');
    try {
      writeConfig(home, {
        openviking: { baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'mltrunk' },
        sources: [
          { id: 'sa', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          { id: 'sb', baseUrl: mock.url, kbUri: 'viking://kb/b', project: 'p2', scope: 'global', enabled: true },
        ],
      });
      const run = await runCli(['index'], home);
      assert.equal(run.code, 0, run.stderr);
      const base = mock.url;
      assert.deepEqual(normalize(run.stdout, home).split('\n'), [
        `索引文件: <HOME>${path.sep}index.db`,
        'sources: sa(viking://kb/a, project=p1, scope=project) | sb(viking://kb/b, project=p2, scope=global)',
        `[sa] 开始: ${base} kbUri=viking://kb/a project=p1 scope=project`,
        '[sa] [1/1] indexed viking://kb/a/A.md',
        '[sa] 索引完成: total=1 indexed=1 skipped=0 removed=0 failed=0 documents=1 sections=2',
        `[sb] 开始: ${base} kbUri=viking://kb/b project=p2 scope=global`,
        '[sb] [1/1] indexed viking://kb/b/B.md',
        '[sb] 索引完成: total=1 indexed=1 skipped=0 removed=0 failed=0 documents=1 sections=1',
        '清理未配置 source: 删除 0 文档',
      ]);
    } finally {
      cleanupTempDir(home);
      await mock.close();
    }
  });

  it('L4 多源一源失败：另一源完成 + 失败行 + 跳过清理，exit 1，未 prune', async () => {
    const mock = await startOpenVikingMock({
      docs: [
        { uri: 'viking://kb/a/A.md', content: DOC_A },
        { uri: 'viking://kb/b/B.md', content: DOC_B },
      ],
      failLs: (root) => (root === 'viking://kb/a' ? 500 : undefined),
      errorBody: 'boom',
    });
    const home = makeTempDir('t4-cli-multi-fail-');
    try {
      writeConfig(home, {
        openviking: { baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'mltrunk' },
        sources: [
          { id: 'sa', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
          { id: 'sb', baseUrl: mock.url, kbUri: 'viking://kb/b', project: 'p2', scope: 'project', enabled: true },
        ],
      });
      const run = await runCli(['index'], home);
      assert.equal(run.code, 1, `失败必须 exit 1（stdout=${run.stdout}）`);
      const base = mock.url;
      const lines = normalize(run.stdout, home).split('\n');
      assert.deepEqual(lines, [
        `索引文件: <HOME>${path.sep}index.db`,
        'sources: sa(viking://kb/a, project=p1, scope=project) | sb(viking://kb/b, project=p2, scope=project)',
        `[sa] 开始: ${base} kbUri=viking://kb/a project=p1 scope=project`,
        `[sb] 开始: ${base} kbUri=viking://kb/b project=p2 scope=project`,
        '[sb] [1/1] indexed viking://kb/b/B.md',
        '[sb] 索引完成: total=1 indexed=1 skipped=0 removed=0 failed=0 documents=1 sections=1',
      ]);
      assert.deepEqual(normalize(run.stderr, home).split('\n'), [
        '[sa] 失败: OpenViking HTTP 500: boom',
        '有 source 索引失败，跳过清理未配置 source',
      ]);
      assert.equal(lines.some((line) => line.startsWith('清理未配置 source')), false, '失败不得 prune');
    } finally {
      cleanupTempDir(home);
      await mock.close();
    }
  });
});

describe('cli index：失败与空配置 golden', () => {
  it('L5 单源顶层失败：stdout 只有索引文件/KB，stderr 一条 fatal，exit 1', async () => {
    const mock = await startOpenVikingMock({
      docs: [{ uri: 'viking://kb/a/A.md', content: DOC_A }],
      failLs: () => 500,
      errorBody: 'boom',
    });
    const home = makeTempDir('t4-cli-single-fail-');
    try {
      writeConfig(home, { openviking: { baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'mltrunk' } });
      const run = await runCli(['index'], home);
      assert.equal(run.code, 1);
      assert.deepEqual(normalize(run.stdout, home).split('\n'), [
        `索引文件: <HOME>${path.sep}index.db`,
        'KB: viking://kb/a',
      ]);
      assert.deepEqual(normalize(run.stderr, home).split('\n'), ['fatal: OpenViking HTTP 500: boom']);
    } finally {
      cleanupTempDir(home);
      await mock.close();
    }
  });

  it('L6 无 enabled source：提示未执行、exit 1、stdout 为空', async () => {
    const mock = await startOpenVikingMock({ docs: [] });
    const home = makeTempDir('t4-cli-none-');
    try {
      writeConfig(home, {
        sources: [
          { id: 'off', baseUrl: mock.url, kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: false },
        ],
      });
      const run = await runCli(['index'], home);
      assert.equal(run.code, 1);
      assert.equal(normalize(run.stdout, home), '');
      assert.deepEqual(normalize(run.stderr, home).split('\n'), ['配置没有 enabled source，索引未执行']);
      assert.equal(mock.hits.length, 0, '没有 enabled source 时不得发任何请求');
    } finally {
      cleanupTempDir(home);
      await mock.close();
    }
  });
});
