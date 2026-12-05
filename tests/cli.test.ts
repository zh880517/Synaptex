/**
 * CLI 参数解析的真实行为测试（spawn `dist/src/cli.js`）。
 *
 * 背景（M1.2-C 审查 SF-1）：`search`/`answer` 的 `--project`/`--scopes` 在空格分隔形式下缺值
 * （后接另一个 `--flag` 或已到末尾）时，曾把下一个 flag 当成值并 exit 0，静默产生错误查询。
 * 本文件只覆盖**解析失败路径**（不进入网络/索引），断言 exit 2 + stderr 文案。
 * 运行期临时文件只落 `<repo>/.tmp/tests`：`SYNAPTEX_HOME` 指向 makeTempDir()，测试后清理。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const CLI_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'cli.js');

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** 以真实 node 进程运行 CLI；SYNAPTEX_HOME 指向本次测试的临时目录。 */
function runCli(args: readonly string[], synaptexHome: string): CliRun {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: WORKSPACE_ROOT,
    encoding: 'utf8',
    env: { ...process.env, SYNAPTEX_HOME: synaptexHome },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

test('CLI search/answer：--project/--scopes 缺值不得吞下一个 flag（exit 2，不输出 JSON）', () => {
  const synaptexHome = makeTempDir('cli-flags-');
  try {
    const cases: ReadonlyArray<{ args: string[]; expectedStderr: string }> = [
      // 下一 token 是另一个 flag：不得把 `--scopes` 当成 project 值。
      { args: ['search', '--project', '--scopes', 'global', 'q'], expectedStderr: '--project 缺少取值' },
      // 末尾缺值。
      { args: ['search', '--project'], expectedStderr: '--project 缺少取值' },
      // answer 同样处理。
      { args: ['answer', '--project', '--scopes', 'global', 'q'], expectedStderr: '--project 缺少取值' },
      // 非法 scopes 组合仍 exit 2。
      { args: ['answer', '--scopes', 'project,bad', 'q'], expectedStderr: '--scopes 需为 project,global 的组合' },
    ];
    for (const { args, expectedStderr } of cases) {
      const run = runCli(args, synaptexHome);
      assert.equal(run.status, 2, `exit code 应为 2：synaptex ${args.join(' ')}\nstderr=${run.stderr}`);
      assert.ok(
        run.stderr.includes(expectedStderr),
        `stderr 应包含「${expectedStderr}」：synaptex ${args.join(' ')}\nstderr=${run.stderr}`,
      );
      assert.equal(run.stdout.trim(), '', `解析失败不得输出 JSON：synaptex ${args.join(' ')}\nstdout=${run.stdout}`);
    }
  } finally {
    cleanupTempDir(synaptexHome);
  }
});
