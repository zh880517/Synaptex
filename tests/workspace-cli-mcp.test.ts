/**
 * R6（CR-7 部分）· CLI `commandMcp` workspace 装配：
 * - 静态锁：`src/cli.ts` 的 commandMcp 必须构造 createWorkspaceRuntime，把 workspaceRuntime 传入
 *   buildAnswerService，并在无 answer 时用同一 runtime 构造 WorkspaceAnswerService，
 *   最后把 workspaceAnswer 传给 runMcpStdio；
 * - 最小可执行断言：无索引时 `synaptex mcp` 干净退出（exit 1 + 明确提示），不挂起、不写用户目录。
 *
 * 说明：commandMcp 未导出且真实 stdio 装配依赖 index.db / DSH profile / 交互信号，端到端
 * 子进程验证成本高且需阻塞 stdin；故采用「关键调用静态锁 + CLI 最小行为」组合，理由记入报告。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

const CLI_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'cli.js');

function readCli(): string {
  return readFileSync(path.join(WORKSPACE_ROOT, 'src', 'cli.ts'), 'utf8');
}

function commandMcpBody(): string {
  const source = readCli();
  const start = source.indexOf('async function commandMcp()');
  assert.ok(start >= 0, 'cli.ts 缺少 commandMcp');
  const end = source.indexOf('async function commandDshCheck()', start);
  assert.ok(end > start, '找不到 commandMcp 结束边界');
  return source.slice(start, end);
}

describe('R6 CLI commandMcp workspace 装配', () => {
  it('静态锁：createWorkspaceRuntime → buildAnswerService(第 7 参) → WorkspaceAnswerService 回退 → runMcpStdio(workspaceAnswer)', () => {
    const body = commandMcpBody();
    assert.match(body, /const workspaceRuntime = createWorkspaceRuntime\(\{\s*dataDir: dataDir\(\)/, 'commandMcp 必须构造 workspace runtime');
    assert.match(
      body,
      /buildAnswerService\(config, store, bareGateway, undefined, prepared\.llm\.dshHome, prepared\.llm, workspaceRuntime\)/,
      'buildAnswerService 必须传 workspaceRuntime',
    );
    assert.match(body, /new WorkspaceAnswerService\(\{[\s\S]*?workspaces: workspaceRuntime\.store,[\s\S]*?codeGraph: workspaceRuntime\.detector,[\s\S]*?codeGraphBackend: workspaceRuntime\.codeGraph,[\s\S]*?grepBackend: workspaceRuntime\.grep,/);
    assert.match(body, /runMcpStdio\(\{[\s\S]*?workspaceAnswer,[\s\S]*?\}\)/);
    // 既有 cli-profile 静态锁不回归：answer/mcp 两处仍传运行时 profile。
    const full = readCli();
    assert.equal(
      [...full.matchAll(/buildAnswerService\(config, store, \w+, undefined, prepared\.llm\.dshHome, prepared\.llm/g)].length,
      2,
    );
  });

  it('最小行为：无索引时 `cli mcp` 立即 exit 1 并提示先重建索引（不挂起）', () => {
    const home = makeTempDir('cli-mcp-ws-');
    try {
      const run = spawnSync(process.execPath, [CLI_PATH, 'mcp'], {
        cwd: WORKSPACE_ROOT,
        env: { ...process.env, SYNAPTEX_HOME: home },
        encoding: 'utf8',
        timeout: 15_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(run.status, 1, `exit=${String(run.status)} stderr=${run.stderr}`);
      assert.match(run.stderr, /没有章节索引/);
      assert.match(run.stderr, /重建索引/);
    } finally {
      cleanupTempDir(home);
    }
  });
});
