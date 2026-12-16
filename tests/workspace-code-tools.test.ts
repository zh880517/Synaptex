/**
 * T5 · 代码工具后端与 DSH 工具注册（plan.md §3.5 / 测试清单 T5）。
 * 全部离线：fake runner / 临时 `.tmp/tests` 工作区；不触真实 CodeGraph。
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ToolState } from '../src/answer/tool-state.js';
import {
  createCodeGraphBackend,
  parseSearchOutput,
  truncateCodegraphRead,
} from '../src/workspace/codegraph.js';
import { createGrepBackend } from '../src/workspace/grep.js';
import { registerCodeTools } from '../src/workspace/tools.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import type { CommandResult, CommandRunner } from '../src/workspace/detect.js';

const WS = '/ws/proj';

function ok(stdout: string): CommandResult {
  return { stdout, stderr: '', exitCode: 0, timedOut: false };
}

function recording(handler: (args: readonly string[], index: number) => CommandResult | Promise<CommandResult>): {
  run: CommandRunner;
  calls: Array<{ command: string; args: readonly string[]; options: { timeoutMs: number } }>;
} {
  const calls: Array<{ command: string; args: readonly string[]; options: { timeoutMs: number } }> = [];
  const run: CommandRunner = async (command, args, options) => {
    calls.push({ command, args: [...args], options });
    return await handler(args, calls.length - 1);
  };
  return { run, calls };
}

function codegraphBackend(handlers: { search?: CommandResult | Promise<CommandResult>; read?: CommandResult | Promise<CommandResult> } = {}) {
  const commands: Array<{ command: string; args: readonly string[]; options: { timeoutMs: number } }> = [];
  const run: CommandRunner = async (command, args, options) => {
    commands.push({ command, args: [...args], options });
    const key = args.includes('query') ? 'search' : 'read';
    const value = handlers[key] ?? ok(key === 'search' ? '[]' : 'text');
    return await value;
  };
  const backend = createCodeGraphBackend({
    detector: { locate: () => ({ command: 'codegraph', args: ['prefix'] }) },
    run,
  });
  return { backend, commands };
}

describe('T5 codegraph_search 后端', () => {
  it('映射字段/node.filePath/startLine/可选字段；噪声 truncation notice 在 JSON 之前也能解析', async () => {
    const stdout = [
      'Results truncated at 2; pass --limit to widen.',
      JSON.stringify([
        {
          node: {
            name: 'foo',
            kind: 'function',
            filePath: 'src\\a.ts',
            startLine: 3,
            endLine: 8,
            qualifiedName: 'A.foo',
            signature: 'foo(): void',
          },
          score: 1,
        },
        {
          node: { name: 'Bar', kind: 'class', filePath: 'src/b.ts', startLine: 1, endLine: 20 },
          score: 2,
        },
      ]),
      'trailing text',
    ].join('\n');
    const { backend, commands } = codegraphBackend({ search: ok(stdout) });
    const outcome = await backend.search(WS, { query: ' foo ', limit: 1 });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const parsed = JSON.parse(outcome.text) as {
      results: Array<Record<string, unknown>>;
      truncated: boolean;
    };
    assert.equal(parsed.truncated, true, '出现 Results truncated 提示 AND 条数>limit');
    assert.equal(parsed.results.length, 1);
    assert.deepEqual(parsed.results[0], {
      name: 'foo',
      kind: 'function',
      file: 'src/a.ts',
      line: 3,
      endLine: 8,
      qualifiedName: 'A.foo',
      signature: 'foo(): void',
    });
    assert.deepEqual(commands[0]?.args, [
      'prefix', 'query', '-j', '-p', WS, '--limit', '1', 'foo',
    ]);
    assert.equal(commands[0]?.options.timeoutMs, 8_000);
  });

  it('无截断提示且条数<=limit → truncated:false；可选字段缺失时不出现', async () => {
    const stdout = JSON.stringify([
      { node: { name: 'Bar', kind: 'class', filePath: 'src/b.ts', startLine: 1, endLine: 20 } },
    ]);
    const { backend } = codegraphBackend({ search: ok(stdout) });
    const outcome = await backend.search(WS, { query: 'Bar' });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const parsed = JSON.parse(outcome.text) as { results: Array<Record<string, unknown>>; truncated: boolean };
    assert.equal(parsed.truncated, false);
    assert.deepEqual(parsed.results[0], {
      name: 'Bar', kind: 'class', file: 'src/b.ts', line: 1, endLine: 20,
    });
    assert.equal('qualifiedName' in parsed.results[0]!, false);
    assert.equal('signature' in parsed.results[0]!, false);
  });

  it('坏 JSON / 非零 / 超时 → {ok:false}；query 边界与 limit 默认/钳位', async () => {
    const bad = codegraphBackend({ search: ok('not-json') });
    assert.equal((await bad.backend.search(WS, { query: 'x' })).ok, false);
    const nonZero = codegraphBackend({ search: { stdout: '', stderr: 'boom', exitCode: 2, timedOut: false } });
    assert.equal((await nonZero.backend.search(WS, { query: 'x' })).ok, false);
    const timedOut = codegraphBackend({ search: { stdout: '', stderr: '', exitCode: null, timedOut: true } });
    assert.equal((await timedOut.backend.search(WS, { query: 'x' })).ok, false);

    const recordingBackend = codegraphBackend({ search: ok('[]') });
    const empty = await recordingBackend.backend.search(WS, { query: '   ' });
    assert.equal(empty.ok, false);
    const long = await recordingBackend.backend.search(WS, { query: 'x'.repeat(501) });
    assert.equal(long.ok, false);
    const optionLike = await recordingBackend.backend.search(WS, { query: '-rf' });
    assert.equal(optionLike.ok, false, '以 - 开头的 query 不能被当成 CLI 选项');
    await recordingBackend.backend.search(WS, { query: 'x', limit: 0 });
    await recordingBackend.backend.search(WS, { query: 'x', limit: 999 });
    await recordingBackend.backend.search(WS, { query: 'x' });
    assert.equal(recordingBackend.commands[0]?.args.includes('1'), true);
    assert.deepEqual(recordingBackend.commands[0]?.args.slice(-3), ['--limit', '1', 'x']);
    assert.deepEqual(recordingBackend.commands[1]?.args.slice(-3), ['--limit', '20', 'x']);
    assert.deepEqual(recordingBackend.commands[2]?.args.slice(-3), ['--limit', '8', 'x']);
  });

  it('parseSearchOutput：纯函数契约（ok/text 或 ok:false）', () => {
    const okOutcome = parseSearchOutput(JSON.stringify([{ node: { name: 'a', kind: 'function', filePath: 'a.ts', startLine: 1 } }]), 8);
    assert.equal(okOutcome.ok, true);
    const badOutcome = parseSearchOutput('{bad', 8);
    assert.equal(badOutcome.ok, false);
  });

  it('CR-10：truncated 只由截断提示行/超 limit 决定，字段文本含 Results truncated 不误报', async () => {
    const fieldTextOnly = JSON.stringify([
      {
        node: {
          name: 'Results truncated helper',
          kind: 'function',
          filePath: 'src/Results truncated.ts',
          startLine: 1,
          endLine: 3,
          signature: 'Results truncated(): void',
        },
      },
    ]);
    const { backend } = codegraphBackend({ search: ok(fieldTextOnly) });
    const outcome = await backend.search(WS, { query: 'helper', limit: 8 });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const parsed = JSON.parse(outcome.text) as { results: unknown[]; truncated: boolean };
    assert.equal(parsed.truncated, false, '字段文本不得触发 truncated');
    assert.equal(parsed.results.length, 1);

    const withNoticeLine = ['Results truncated at 5; pass --limit to widen.', fieldTextOnly].join('\n');
    const noticeBackend = codegraphBackend({ search: ok(withNoticeLine) });
    const noticeOutcome = await noticeBackend.backend.search(WS, { query: 'helper', limit: 8 });
    assert.equal(noticeOutcome.ok, true);
    if (!noticeOutcome.ok) return;
    const noticeParsed = JSON.parse(noticeOutcome.text) as { results: unknown[]; truncated: boolean };
    assert.equal(noticeParsed.truncated, true, '真实提示行仍判 truncated');
    assert.equal(noticeParsed.results.length, 1);
  });
});

describe('T5 codegraph_read 后端', () => {
  it('三种命令形态：symbol / symbol+file / file-only（offset/limit 仅 file 模式）', async () => {
    const { backend, commands } = codegraphBackend({ read: ok('source code') });
    const symbolOnly = await backend.read(WS, { symbol: 'Sym' });
    assert.equal(symbolOnly.ok, true);
    assert.deepEqual(commands[0]?.args, ['prefix', 'node', '-p', WS, 'Sym']);

    const both = await backend.read(WS, { symbol: 'Sym', file: 'src/a.ts' });
    assert.equal(both.ok, true);
    assert.deepEqual(commands[1]?.args, ['prefix', 'node', '-p', WS, 'Sym', '-f', 'src/a.ts']);

    const fileOnly = await backend.read(WS, { file: 'src/a.ts' });
    assert.equal(fileOnly.ok, true);
    assert.deepEqual(commands[2]?.args, [
      'prefix', 'node', '-p', WS, '-f', 'src/a.ts', '--offset', '1', '--limit', '80',
    ]);

    await backend.read(WS, { file: 'src/a.ts', offset: 10, limit: 20 });
    assert.deepEqual(commands[3]?.args, [
      'prefix', 'node', '-p', WS, '-f', 'src/a.ts', '--offset', '10', '--limit', '20',
    ]);

    await backend.read(WS, { file: 'src/a.ts', offset: 0, limit: 999 });
    assert.deepEqual(commands[4]?.args.slice(-4), ['--offset', '1', '--limit', '200']);
  });

  it('参数校验：至少 symbol/file；symbol 模式拒绝 offset/limit；file 必须相对路径', async () => {
    const { backend } = codegraphBackend({ read: ok('x') });
    assert.equal((await backend.read(WS, {})).ok, false);
    assert.equal((await backend.read(WS, { symbol: '-rf' })).ok, false, '以 - 开头的 symbol 不能被当成 CLI 选项');
    assert.equal((await backend.read(WS, { symbol: 'Sym', offset: 2 })).ok, false);
    assert.equal((await backend.read(WS, { symbol: 'Sym', limit: 2 })).ok, false);
    assert.equal((await backend.read(WS, { symbol: 'Sym', file: 'src/a.ts', offset: 2 })).ok, false);
    for (const file of ['../escape.ts', '/abs.ts', 'C:\\abs.ts', 'a\0b.ts', '']) {
      const outcome = await backend.read(WS, { file });
      assert.equal(outcome.ok, false, `应拒绝 file=${JSON.stringify(file)}`);
    }
  });

  it('输出超过 8000 字符截断并带固定标记，总长 ≤8000', async () => {
    const long = 'x'.repeat(9000);
    const { backend } = codegraphBackend({ read: ok(long) });
    const outcome = await backend.read(WS, { file: 'src/a.ts' });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.text.length <= 8000, true);
    assert.equal(outcome.text.endsWith('\n...[truncated]'), true);
    assert.equal(outcome.text.startsWith('x'.repeat(100)), true);
    const small = truncateCodegraphRead('short');
    assert.deepEqual(small, { text: 'short', truncated: false });
  });

  it('非零/超时 → {ok:false}', async () => {
    const nonZero = codegraphBackend({ read: { stdout: '', stderr: 'fail', exitCode: 1, timedOut: false } });
    assert.equal((await nonZero.backend.read(WS, { symbol: 'X' })).ok, false);
    const timeout = codegraphBackend({ read: { stdout: '', stderr: '', exitCode: null, timedOut: true } });
    assert.equal((await timeout.backend.read(WS, { symbol: 'X' })).ok, false);
  });
});

describe('T5 code_grep 后端', () => {
  it('rg 后端：参数含 -F -s/--context/--，无 -i；解析 match/context 并排除匹配行', async () => {
    const rgOut = [
      JSON.stringify({ type: 'begin', data: { path: { text: 'src/a.ts' } } }),
      JSON.stringify({ type: 'context', data: { path: { text: 'src/a.ts' }, lines: { text: 'before\n' }, line_number: 1 } }),
      JSON.stringify({ type: 'match', data: { path: { text: 'src/a.ts' }, lines: { text: 'foo here\n' }, line_number: 2 } }),
      JSON.stringify({ type: 'context', data: { path: { text: 'src/a.ts' }, lines: { text: 'after\n' }, line_number: 3 } }),
      JSON.stringify({ type: 'end', data: { path: { text: 'src/a.ts' } } }),
    ].join('\n');
    const { run, calls } = recording(() => ok(rgOut));
    const backend = createGrepBackend({
      run,
      env: { PATH: '/fake/bin' },
      platform: 'linux',
      exists: (p) => p === '/fake/bin/rg',
    });
    const outcome = await backend.grep(WS, { pattern: 'foo', contextLines: 1 });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.deepEqual(JSON.parse(outcome.text), {
      matches: [{
        file: 'src/a.ts',
        line: 2,
        text: 'foo here',
        context: [{ line: 1, text: 'before' }, { line: 3, text: 'after' }],
      }],
      truncated: false,
    });
    assert.equal(calls[0]?.command, '/fake/bin/rg');
    const args = calls[0]?.args ?? [];
    assert.equal(args.includes('-F'), true);
    assert.equal(args.includes('-s'), true);
    assert.equal(args.includes('-i'), false);
    assert.equal(args.includes('-n'), false);
    assert.equal(args[args.indexOf('--context') + 1], '1');
    assert.equal(args.includes('--'), true);
    assert.equal(args[args.indexOf('--') + 1], 'foo');
  });

  it('rg 0 匹配（exit 1）即成功空结果；超过 limit 截断 truncated:true', async () => {
    const none = createGrepBackend({
      run: recording(() => ({ stdout: '', stderr: '', exitCode: 1, timedOut: false })).run,
      env: { PATH: '/fake' },
      platform: 'linux',
      exists: (p) => p === '/fake/rg',
    });
    assert.deepEqual(JSON.parse(((await none.grep(WS, { pattern: 'foo' })) as { ok: true; text: string }).text), {
      matches: [],
      truncated: false,
    });

    const many = [1, 2, 3].map((line) => JSON.stringify({
      type: 'match',
      data: { path: { text: 'src/a.ts' }, lines: { text: `foo ${line}\n` }, line_number: line },
    })).join('\n');
    const limited = createGrepBackend({
      run: recording(() => ok(many)).run,
      env: { PATH: '/fake' },
      platform: 'linux',
      exists: (p) => p === '/fake/rg',
    });
    const outcome = await limited.grep(WS, { pattern: 'foo', limit: 1 });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const parsed = JSON.parse(outcome.text) as { matches: unknown[]; truncated: boolean };
    assert.equal(parsed.matches.length, 1);
    assert.equal(parsed.truncated, true);
  });

  it('CR-9：rg 超时后立即停止后端链（不启动 git grep / 内置扫描），在超时窗口内返回 ok:false', async () => {
    const dir = makeTempDir('grep-timeout-');
    try {
      mkdirSync(path.join(dir, '.git'));
      writeFileSync(path.join(dir, 'a.txt'), 'foo match\n', 'utf8');
      const calls: Array<{ command: string; args: readonly string[] }> = [];
      const run: CommandRunner = async (command, args) => {
        calls.push({ command, args: [...args] });
        // 第一个后端（rg）永不返回（超时由 runCommand 的计时器兜住）。
        return await new Promise<CommandResult>(() => undefined);
      };
      const backend = createGrepBackend({
        run,
        env: { PATH: '/fake/bin' },
        platform: 'linux',
        exists: (p) => p === '/fake/bin/rg',
        timeoutMs: 30,
      });
      const started = Date.now();
      const outcome = await backend.grep(dir, { pattern: 'foo' });
      assert.ok(Date.now() - started < 1500, '超时必须在注入窗口内返回');
      assert.equal(outcome.ok, false);
      assert.equal(calls.length, 1, '不得 fallthrough 到 git grep 或内置扫描');
      assert.equal(calls[0]?.command, '/fake/bin/rg');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('git grep：仅在 .git 存在时执行；参数严格为 --no-color -n -F -I -C -e -- 且不含 -s；解析 match/context', async () => {
    const dir = makeTempDir('grep-git-');
    try {
      mkdirSync(path.join(dir, '.git'));
      mkdirSync(path.join(dir, 'src'));
      writeFileSync(path.join(dir, 'src', 'a.ts'), 'before\nfoo here\nafter\n', 'utf8');
      const gitOut = ['src/a.ts-1-before', 'src/a.ts:2:foo here', 'src/a.ts-3-after'].join('\n');
      const { run, calls } = recording(() => ok(gitOut));
      const backend = createGrepBackend({
        run,
        env: { PATH: '' },
        platform: 'linux',
      });
      const outcome = await backend.grep(dir, { pattern: 'foo', contextLines: 1 });
      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      assert.deepEqual(JSON.parse(outcome.text), {
        matches: [{
          file: 'src/a.ts',
          line: 2,
          text: 'foo here',
          context: [{ line: 1, text: 'before' }, { line: 3, text: 'after' }],
        }],
        truncated: false,
      });
      const args = calls[0]?.args ?? [];
      assert.equal(calls[0]?.command, 'git');
      // F1 回归锁：git grep 不接受 rg 风格的 -s（git 2.56 报 unknown switch 's'），
      // 参数必须严格按序为：-C <workspace> grep --no-color -n -F -I -C <n> -e <pattern> -- <path>。
      assert.deepEqual(args, [
        '-C', path.resolve(dir),
        'grep',
        '--no-color',
        '-n',
        '-F',
        '-I',
        '-C', '1',
        '-e', 'foo',
        '--', '.',
      ]);
      assert.equal(args.includes('-s'), false, 'git grep 不得携带 -s（F1 回归锁）');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('非 git 仓库跳过 git grep；内置扫描跳过排除目录/二进制/>1MiB，context 不含匹配行', async () => {
    const dir = makeTempDir('grep-builtin-');
    try {
      writeFileSync(path.join(dir, 'visible.txt'), 'line one\nfoo match\nline three\n', 'utf8');
      for (const skipped of ['node_modules', '.codegraph', 'dist', 'build']) {
        mkdirSync(path.join(dir, skipped), { recursive: true });
        writeFileSync(path.join(dir, skipped, 'hidden.txt'), 'foo in skipped\n', 'utf8');
      }
      writeFileSync(path.join(dir, 'bin.dat'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from('foo binary')]));
      const big = Buffer.alloc(1024 * 1024 + 100, 65);
      big.write('foo big', 0, 'utf8');
      writeFileSync(path.join(dir, 'big.txt'), big);
      const { run, calls } = recording(() => ok(''));
      const backend = createGrepBackend({ run, env: { PATH: '' }, platform: 'linux' });
      const outcome = await backend.grep(dir, { pattern: 'foo', contextLines: 1 });
      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      const parsed = JSON.parse(outcome.text) as {
        matches: Array<{ file: string; line: number; text: string; context: Array<{ line: number; text: string }> }>;
        truncated: boolean;
      };
      assert.deepEqual(parsed.matches, [{
        file: 'visible.txt',
        line: 2,
        text: 'foo match',
        context: [{ line: 1, text: 'line one' }, { line: 3, text: 'line three' }],
      }]);
      assert.equal(parsed.truncated, false);
      assert.equal(calls.length, 0, '非 git 且无 rg 时不得调用外部命令');

      // .git 目录存在（git grep 失败时落回内置扫描）：内置扫描必须跳过 .git。
      mkdirSync(path.join(dir, '.git'), { recursive: true });
      writeFileSync(path.join(dir, '.git', 'hidden.txt'), 'foo in git dir\n', 'utf8');
      const failingGit = recording(() => ({ stdout: '', stderr: 'not a repo', exitCode: 128, timedOut: false }));
      const withGit = createGrepBackend({ run: failingGit.run, env: { PATH: '' }, platform: 'linux' });
      const gitOutcome = await withGit.grep(dir, { pattern: 'foo', contextLines: 1 });
      assert.equal(gitOutcome.ok, true);
      if (gitOutcome.ok) {
        const parsedGit = JSON.parse(gitOutcome.text) as { matches: Array<{ file: string }> };
        assert.deepEqual(parsedGit.matches.map((item) => item.file), ['visible.txt']);
      }
      assert.equal(failingGit.calls.length, 1, 'git 仓库尝试过 git grep，失败后落回内置扫描');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('内置扫描 limit/truncated 与路径逃逸/不存在路径拒绝', async () => {
    const dir = makeTempDir('grep-limits-');
    try {
      writeFileSync(path.join(dir, 'many.txt'), 'foo 1\nfoo 2\nfoo 3\n', 'utf8');
      const backend = createGrepBackend({ env: { PATH: '' }, platform: 'linux' });
      const limited = await backend.grep(dir, { pattern: 'foo', limit: 1, contextLines: 0 });
      assert.equal(limited.ok, true);
      if (!limited.ok) return;
      const parsed = JSON.parse(limited.text) as { matches: unknown[]; truncated: boolean };
      assert.equal(parsed.matches.length, 1);
      assert.equal(parsed.truncated, true);

      assert.equal((await backend.grep(dir, { pattern: 'foo', path: '../escape' })).ok, false);
      assert.equal((await backend.grep(dir, { pattern: 'foo', path: '/etc/passwd' })).ok, false);
      assert.equal((await backend.grep(dir, { pattern: 'foo', path: 'no-such-dir' })).ok, false);
      assert.equal((await backend.grep(dir, { pattern: '' })).ok, false);
      assert.equal((await backend.grep(dir, { pattern: 'foo', limit: 'x' as unknown as number })).ok, false);
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('T5 registerCodeTools：条件注册/预算/失败归一', () => {
  function fakeAgentCtx() {
    const defs = new Map<string, any>();
    const agentCtx = {
      tools: {
        register(def: any) {
          defs.set(def.name, def);
        },
      },
    };
    return { agentCtx, defs };
  }

  function fakeBackends() {
    const invalidated: Array<{ workspace: string; reason?: string }> = [];
    return {
      invalidated,
      detector: {
        invalidate: (workspace: string, reason?: string) => {
          invalidated.push({ workspace, reason });
        },
      },
      codeGraph: {
        search: async () => ({ ok: true as const, text: 'SEARCH_OK' }),
        read: async () => ({ ok: true as const, text: 'READ_OK' }),
      },
      grep: {
        grep: async () => ({ ok: true as const, text: 'GREP_OK' }),
      },
    };
  }

  it('条件注册：可用时三工具；不可用时只 code_grep；参数都不含 workspace', async () => {
    const backends = fakeBackends();
    const withAll = fakeAgentCtx();
    await registerCodeTools(withAll.agentCtx, {
      workspace: WS,
      state: new ToolState({ maxToolCalls: 12, maxSearchCalls: 4, maxExpandCalls: 2 }, { codegraphSearch: 4, codegraphRead: 4, codeGrep: 3 }),
      detector: backends.detector,
      codeGraphAvailable: true,
      codeGraph: backends.codeGraph,
      grep: backends.grep,
    }, (spec: any) => spec);
    assert.deepEqual([...withAll.defs.keys()].sort(), ['code_grep', 'codegraph_read', 'codegraph_search']);
    for (const def of withAll.defs.values()) {
      assert.equal('workspace' in def.parameters, false, `${def.name} 不得有 workspace 参数`);
    }

    const withoutGraph = fakeAgentCtx();
    await registerCodeTools(withoutGraph.agentCtx, {
      workspace: WS,
      state: new ToolState({ maxToolCalls: 12, maxSearchCalls: 4, maxExpandCalls: 2 }, { codegraphSearch: 4, codegraphRead: 4, codeGrep: 3 }),
      detector: backends.detector,
      codeGraphAvailable: false,
      codeGraph: backends.codeGraph,
      grep: backends.grep,
    }, (spec: any) => spec);
    assert.deepEqual([...withoutGraph.defs.keys()], ['code_grep']);
  });

  it('execute 返回 backend 文本；失败/抛异常 → CODE_TOOL_ERROR + invalidate（不抛）', async () => {
    const backends = fakeBackends();
    const { agentCtx, defs } = fakeAgentCtx();
    await registerCodeTools(agentCtx, {
      workspace: WS,
      state: new ToolState({ maxToolCalls: 12, maxSearchCalls: 4, maxExpandCalls: 2 }, { codegraphSearch: 4, codegraphRead: 4, codeGrep: 3 }),
      detector: backends.detector,
      codeGraphAvailable: true,
      codeGraph: {
        search: async () => ({ ok: false as const, message: 'boom' }),
        read: async () => { throw new Error('read exploded'); },
      },
      grep: backends.grep,
    }, (spec: any) => spec);
    const searchDef = defs.get('codegraph_search');
    assert.equal(await searchDef.execute({ query: 'x' }), JSON.stringify({
      error: 'CODE_TOOL_ERROR',
      message: 'boom',
    }));
    assert.equal(backends.invalidated.length, 1);
    assert.equal(backends.invalidated[0]?.workspace, WS);
    const readDef = defs.get('codegraph_read');
    const readResult = await readDef.execute({ symbol: 'X' });
    assert.equal(readResult.includes('"error":"CODE_TOOL_ERROR"'), true);
    assert.equal(readResult.includes('read exploded'), true);
    assert.equal(backends.invalidated.length, 2);
    const grepDef = defs.get('code_grep');
    assert.equal(await grepDef.execute({ pattern: 'x' }), 'GREP_OK');
  });

  it('预算：单项上限 BUDGET_EXCEEDED（固定 instruction）；超时 → CODE_TOOL_ERROR', async () => {
    const backends = fakeBackends();
    const state = new ToolState(
      { maxToolCalls: 12, maxSearchCalls: 4, maxExpandCalls: 2 },
      { codegraphSearch: 1, codegraphRead: 1, codeGrep: 1 },
    );
    const { agentCtx, defs } = fakeAgentCtx();
    await registerCodeTools(agentCtx, {
      workspace: WS,
      state,
      detector: backends.detector,
      codeGraphAvailable: true,
      codeGraph: backends.codeGraph,
      grep: backends.grep,
    }, (spec: any) => spec);
    const searchDef = defs.get('codegraph_search');
    assert.equal(await searchDef.execute({ query: 'x' }), 'SEARCH_OK');
    const blocked = JSON.parse(await searchDef.execute({ query: 'y' }) as string) as Record<string, string>;
    assert.equal(blocked.error, 'BUDGET_EXCEEDED');
    assert.equal(blocked.instruction, '不要再调用工具；立刻用已获得内容输出最终答案正文。');
    assert.equal(state.snapshot().codegraphSearchCalls, 1);

    const slowState = new ToolState(
      { maxToolCalls: 12, maxSearchCalls: 4, maxExpandCalls: 2 },
      { codegraphSearch: 4, codegraphRead: 4, codeGrep: 3 },
    );
    const slow = fakeAgentCtx();
    await registerCodeTools(slow.agentCtx, {
      workspace: WS,
      state: slowState,
      detector: backends.detector,
      codeGraphAvailable: true,
      codeGraph: {
        search: () => new Promise(() => undefined),
        read: async () => ({ ok: true as const, text: '' }),
      },
      grep: backends.grep,
      toolTimeoutMs: 20,
    }, (spec: any) => spec);
    const started = Date.now();
    const timed = await slow.defs.get('codegraph_search').execute({ query: 'x' });
    assert.ok(Date.now() - started < 1000);
    assert.equal(timed.includes('CODE_TOOL_ERROR'), true);
    assert.equal(backends.invalidated.some((item) => item.workspace === WS), true);
  });

  it('CR-8：参数校验失败返回 CODE_TOOL_ERROR 且不调用 invalidate；CLI 失败才 invalidate', async () => {
    const commands: string[][] = [];
    const invalidated: string[] = [];
    let cliResult: CommandResult = ok('[]');
    const backend = createCodeGraphBackend({
      detector: { locate: () => ({ command: 'codegraph', args: ['cli'] }) },
      run: async (_command, args) => {
        commands.push([...args]);
        return cliResult;
      },
    });
    const { agentCtx, defs } = fakeAgentCtx();
    await registerCodeTools(agentCtx, {
      workspace: WS,
      state: new ToolState({ maxToolCalls: 40, maxSearchCalls: 20, maxExpandCalls: 2 }, { codegraphSearch: 20, codegraphRead: 20, codeGrep: 3 }),
      detector: { invalidate: (workspace: string) => { invalidated.push(workspace); } },
      codeGraphAvailable: true,
      codeGraph: backend,
      grep: { grep: async () => ({ ok: true as const, text: 'GREP_OK' }) },
    }, (spec: any) => spec);
    const searchDef = defs.get('codegraph_search');
    const readDef = defs.get('codegraph_read');

    for (const args of [{ query: '-rf' }, { query: 'x'.repeat(501) }, { query: 'x', limit: 'bad' }]) {
      const result = JSON.parse(await searchDef.execute(args) as string) as Record<string, string>;
      assert.equal(result.error, 'CODE_TOOL_ERROR', JSON.stringify(args));
    }
    for (const args of [{}, { file: '../escape.ts' }, { file: 'C:\\abs.ts' }, { symbol: 'Sym', offset: 2 }]) {
      const result = JSON.parse(await readDef.execute(args) as string) as Record<string, string>;
      assert.equal(result.error, 'CODE_TOOL_ERROR', JSON.stringify(args));
    }
    assert.equal(commands.length, 0, '参数校验失败不得调用 CLI');
    assert.equal(invalidated.length, 0, '参数校验失败不得清 CodeGraph 缓存');

    // CLI 失败（非零 / 超时 / 坏 JSON）→ invalidate
    cliResult = { stdout: '', stderr: 'cli boom', exitCode: 2, timedOut: false };
    const failed = JSON.parse(await searchDef.execute({ query: 'ok' }) as string) as Record<string, string>;
    assert.equal(failed.error, 'CODE_TOOL_ERROR');
    assert.equal(commands.length, 1);
    assert.equal(invalidated.length, 1);

    cliResult = ok('not-json');
    const badJson = JSON.parse(await searchDef.execute({ query: 'ok' }) as string) as Record<string, string>;
    assert.equal(badJson.error, 'CODE_TOOL_ERROR');
    assert.equal(invalidated.length, 2, '坏 JSON 属 CLI 失败，需清缓存');
  });
});
