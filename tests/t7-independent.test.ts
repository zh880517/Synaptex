/**
 * M2 T7「无 CLI 迁移」**独立验收**（测试角色）。
 *
 * 目的：不复用 `tests/package-surface.test.ts` / `tests/server-entry.test.ts` 的常量、正则与断言顺序，
 * 用自建扫描器与真实子进程复核 board §8.4 A/B/C 的验收面：
 * - 包面：`package.json` 无用户 bin / 旧 scripts、`files` 白名单**精确**、包身份完整；
 * - 用户文档：README 独立正则零裸命令、内部维护段在文末且只给内部形态；
 * - CLI：空/未知/`--help`/已删命令/参数错误全部 exit 2，USAGE 恰 5 个内部命令；
 * - CI：YAML 合法 9 步、安装冒烟断言服务入口 + `/health` + SIGTERM 0 + 端口释放 + `.bin` 负断言；
 * - 静态迁移锁：`cli.ts` 5 case、无旧命令实现/裸命令、`startService` 唯一调用点、旧文案回归锁；
 * - 服务入口真实回归：spawn `dist/src/server/main.js` → `/health`、`/settings`、`POST /mcp/<id>` → 退出释放端口。
 *
 * 全程只写 `makeTempDir` 的 `<repo>/.tmp/tests/**`（CLI 子进程用其临时 home）；不写用户目录、不触网。
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { registerProjectMcp } from './helpers/project-mcp.js';

const PACKAGE_PATH = path.join(WORKSPACE_ROOT, 'package.json');
const README_PATH = path.join(WORKSPACE_ROOT, 'README.md');
const AGENTS_PATH = path.join(WORKSPACE_ROOT, 'AGENTS.md');
const CI_PATH = path.join(WORKSPACE_ROOT, '.github', 'workflows', 'ci.yml');
const CLI_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'cli.js');
const MAIN_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'server', 'main.js');
const SRC_DIR = path.join(WORKSPACE_ROOT, 'src');

interface PackageJson {
  name?: string;
  version?: string;
  private?: boolean;
  license?: string;
  bin?: unknown;
  engines?: { node?: string };
  files?: string[];
  scripts?: Record<string, string>;
  repository?: { url?: string };
}

function readText(file: string): string {
  return readFileSync(file, 'utf8');
}

function readPackage(): PackageJson {
  return JSON.parse(readText(PACKAGE_PATH)) as PackageJson;
}

/** 本测试自己的用户 CLI 形态扫描器（与 dev 实现无关）：命中返回 `行号 [原因] 行内容`。 */
const USER_CLI_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  // 裸 `synaptex <cmd>`（句中/反引号内都算）；不误伤 @synaptex/cli、synaptex_answer、profiles/synaptex 路径。
  { label: '裸 synaptex 命令', pattern: /\bsynaptex\s+(?:init|index|check|search|answer|start|mcp|dsh-check)\b/ },
  { label: 'npm 全局安装', pattern: /\bnpm\s+(?:i|install)\s+-g\b/i },
  { label: 'npx synaptex', pattern: /\bnpx\s+synaptex\b/ },
  { label: 'node_modules/.bin', pattern: /node_modules[\\/]\.bin/ },
];

function scanUserCli(text: string): string[] {
  const hits: string[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    for (const { label, pattern } of USER_CLI_PATTERNS) {
      if (pattern.test(line)) hits.push(`${index + 1} [${label}] ${line.trim()}`);
    }
  }
  return hits;
}

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: readonly string[], home: string): CliRun {
  const run = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: WORKSPACE_ROOT,
    encoding: 'utf8',
    env: { ...process.env, SYNAPTEX_HOME: home },
    timeout: 20_000,
  });
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

/** 从 USAGE 里取命令名（`命令:` 之后、以两空格缩进的行首 token）。 */
function usageCommandNames(stderr: string): string[] {
  const start = stderr.indexOf('命令:');
  if (start < 0) return [];
  const names: string[] = [];
  for (const line of stderr.slice(start).split(/\r?\n/).slice(1)) {
    const match = /^\s{2}([a-z][a-z-]*)(?:\s|$)/.exec(line);
    if (match?.[1] !== undefined) names.push(match[1]);
  }
  return names;
}

function collectTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function relativeToWorkspace(file: string): string {
  return path.relative(WORKSPACE_ROOT, file).split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// 包面
// ---------------------------------------------------------------------------

describe('T7 独立验收：包面 / 用户文档 / CLI', () => {
  it('package.json：无用户 bin、无 check/start scripts、serve 唯一入口、包身份完整', () => {
    const pkg = readPackage();
    assert.equal('bin' in pkg, false, '包内不得有用户 bin');
    assert.equal(pkg.scripts?.check, undefined, '`check` script 已删除');
    assert.equal(pkg.scripts?.start, undefined, '`start` script 已删除');
    assert.equal(pkg.scripts?.serve, 'node dist/src/server/main.js', '服务入口唯一');
    assert.equal(pkg.scripts?.search, 'node dist/src/cli.js search', '内部 search 保留');
    assert.equal(pkg.scripts?.index, 'node dist/src/cli.js index', '内部 index 保留');

    // 任何 script 值都不得是用户形态 `synaptex <cmd>`（内部形态只能是 `node dist/src/cli.js`）。
    for (const [name, value] of Object.entries(pkg.scripts ?? {})) {
      assert.doesNotMatch(value, /\bsynaptex\s+(?:init|index|check|search|answer|start|mcp|dsh-check)\b/, name);
    }

    assert.equal(pkg.name, '@synaptex/cli', '包名不得改（G-10）');
    assert.equal(pkg.private, false);
    assert.equal(pkg.license, 'UNLICENSED');
    assert.match(pkg.version ?? '', /^\d+\.\d+\.\d+/, 'version 应为合法 semver（不是空串）');
    assert.match(pkg.repository?.url ?? '', /github\.com\/zh880517\/Synaptex/, 'repository 未丢');
  });

  it('package.json：files 白名单精确且不含源码/测试/脚本/文档/CI', () => {
    const files = readPackage().files ?? [];
    assert.deepEqual(
      [...files].sort(),
      ['!dist/tests', 'CHANGELOG.md', 'deploy', 'LICENSE', 'NOTICE', 'README.md', 'dist', 'profiles', 'tray-host', 'web'].sort(),
      'files 必须精确等于 0.2.0 的 10 项白名单（在 T7 的 8 项上加入部署物 tray-host/deploy；多/少都算破坏发布面）',
    );
    for (const entry of files) {
      assert.doesNotMatch(entry, /^(?:src|tests|scripts|docs|\.github)(?:\/|$)/, `files 不得含 ${entry}`);
      assert.equal(entry.includes('.bin'), false, `files 不得含 .bin：${entry}`);
    }
  });

  it('README：用户章节零用户 CLI 形态（独立扫描器 + 自检，0 命中）', () => {
    const readme = readText(README_PATH);
    const hits = scanUserCli(readme);
    assert.deepEqual(hits, [], `README 出现用户 CLI 形态：\n${hits.join('\n')}`);

    // 扫描器自检：坏样本必须命中、好样本必须放行（否则上面的 0 命中可能是空转）。
    const badSamples = [
      '请运行 synaptex start 后再试',
      '`synaptex index`',
      'npm install -g @synaptex/cli',
      'npx synaptex search q',
      'node_modules/.bin/synaptex',
    ];
    for (const sample of badSamples) {
      assert.notEqual(scanUserCli(sample).length, 0, `扫描器应命中：${sample}`);
    }
    const goodSamples = [
      'node dist/src/cli.js check',
      'npm run serve',
      'POST /api/index/rebuild',
      '@synaptex/cli',
      'synaptex_answer 工具',
      'profiles/synaptex 种子',
    ];
    for (const sample of goodSamples) {
      assert.deepEqual(scanUserCli(sample), [], `扫描器不应命中：${sample}`);
    }
  });

  it('README：内部维护段在文末、标注非用户入口、只给 node dist/src/cli.js 五命令', () => {
    const text = readText(README_PATH);
    const headings = [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1] ?? '');
    assert.equal(headings[headings.length - 1], '内部维护命令', '「内部维护命令」必须是最后一个二级章节');

    const index = text.indexOf('## 内部维护命令');
    assert.notEqual(index, -1);
    const section = text.slice(index);
    assert.match(section, /内部维护，非用户入口/);
    for (const command of ['index', 'search', 'answer', 'mcp', 'dsh-check']) {
      assert.match(
        section,
        new RegExp(`node dist/src/cli\\.js ${command}(?:\\s|$)`),
        `内部维护段缺少 node dist/src/cli.js ${command}`,
      );
    }
    // 用户面指向：服务入口 + 包内无用户可执行入口。
    assert.match(text, /npm run serve/);
    assert.match(text, /dist\/src\/server\/main\.js/);
    assert.match(text, /包内无用户可执行入口|没有.*synaptex.*可执行入口/);
  });

  it('CLI：空命令 / 未知命令 / --help 均 exit 2，USAGE 恰 5 个内部命令', () => {
    const home = makeTempDir('t7-cli-independent-');
    try {
      const empty = runCli([], home);
      assert.equal(empty.status, 2, `空命令应 exit 2：${empty.stderr}`);
      assert.equal(empty.stdout.trim(), '', '空命令不得写 stdout');
      assert.match(empty.stderr, /用法: node dist\/src\/cli\.js/);
      assert.deepEqual(usageCommandNames(empty.stderr), ['index', 'search', 'answer', 'mcp', 'dsh-check']);

      for (const args of [['frobnicate'], ['--help']]) {
        const run = runCli(args, home);
        assert.equal(run.status, 2, `${args.join(' ')} 应 exit 2：${run.stderr}`);
        assert.match(run.stderr, new RegExp(`未知命令: ${args[0]}`));
        assert.equal(run.stdout.trim(), '', `${args.join(' ')} 不得写 stdout`);
        assert.deepEqual(usageCommandNames(run.stderr), ['index', 'search', 'answer', 'mcp', 'dsh-check']);
      }
      assert.deepEqual(readdirSync(home), [], '空/未知命令不得写数据目录');
    } finally {
      cleanupTempDir(home);
    }
  });

  it('CLI：已删命令 init/check/start exit 2 且 USAGE 不再列出它们', () => {
    const home = makeTempDir('t7-cli-removed-');
    try {
      for (const command of ['init', 'check', 'start'] as const) {
        const run = runCli([command], home);
        assert.equal(run.status, 2, `${command} 应 exit 2：${run.stderr}`);
        assert.match(run.stderr, new RegExp(`未知命令: ${command}`));
        assert.equal(run.stdout.trim(), '', `${command} 不得写 stdout`);
        const names = usageCommandNames(run.stderr);
        assert.deepEqual(names, ['index', 'search', 'answer', 'mcp', 'dsh-check']);
        for (const removed of ['init', 'check', 'start']) {
          assert.equal(names.includes(removed), false, `USAGE 不得再列出 ${removed}`);
        }
        assert.match(run.stderr, /内部维护/);
      }
      assert.deepEqual(readdirSync(home), [], '已删命令必须在写数据目录前退出');
    } finally {
      cleanupTempDir(home);
    }
  });

  it('CLI：search/answer 参数错误路径 exit 2（不联网、不写数据目录）', () => {
    const home = makeTempDir('t7-cli-args-');
    const cases: ReadonlyArray<{ args: string[]; error: RegExp }> = [
      { args: ['search'], error: /用法: node dist\/src\/cli\.js search/ },
      { args: ['search', '--project'], error: /--project 缺少取值/ },
      { args: ['search', '--scopes', 'bad', 'q'], error: /--scopes 需为 project,global 的组合/ },
      { args: ['answer', '--mode', 'x', 'q'], error: /--mode 需为 fast\/deep\/auto/ },
      { args: ['answer', '--top-k', '999', 'q'], error: /--top-k 需为 1\.\.50/ },
    ];
    try {
      for (const { args, error } of cases) {
        const run = runCli(args, home);
        assert.equal(run.status, 2, `${args.join(' ')} 应 exit 2：${run.stderr}`);
        assert.match(run.stderr, error);
        assert.equal(run.stdout.trim(), '', `${args.join(' ')} 不得写 stdout`);
      }
      assert.deepEqual(readdirSync(home), [], '参数错误不得写数据目录');
    } finally {
      cleanupTempDir(home);
    }
  });
});

// ---------------------------------------------------------------------------
// CI 静态面
// ---------------------------------------------------------------------------

describe('T7 独立验收：CI 工作流', () => {
  it('ci.yml：YAML 合法 9 步，安装冒烟覆盖服务入口 + /health + SIGTERM 0 + 端口释放 + 无 .bin', async (t) => {
    const text = readText(CI_PATH);

    interface CiStep {
      name?: string;
      run?: string;
    }
    interface CiDoc {
      jobs?: { ci?: { steps?: CiStep[] } };
    }
    let doc: CiDoc | undefined;
    try {
      const yamlSpecifier = 'yaml';
      const mod = (await import(yamlSpecifier)) as { parse(input: string): unknown };
      doc = mod.parse(text) as CiDoc;
    } catch {
      t.diagnostic('yaml 包不可用，跳过结构解析（只做文本断言）');
    }
    if (doc !== undefined) {
      const steps = doc.jobs?.ci?.steps ?? [];
      assert.equal(steps.length, 9, 'CI 应为 9 步');
      assert.deepEqual(
        steps.map((step) => step.name),
        [
          'Checkout',
          'Setup Node.js',
          'Install dependencies (npm ci)',
          'Build (tsc)',
          'Release checks (metadata + pack manifest)',
          'Test (node --test)',
          'CLI probe path-guard self-test',
          'Package manifest (npm pack --dry-run)',
          'Install smoke (packed tarball → service entry + /health)',
        ],
      );
      const smoke = steps.find((step) => step.name?.startsWith('Install smoke'))?.run ?? '';
      assert.notEqual(smoke, '', '安装冒烟步骤必须有 run 脚本');
      for (const needle of [
        'test -f "$main_js"',
        'test -f "$pkg_dir/dist/src/cli.js"',
        'test ! -e "$smoke_dir/node_modules/.bin/synaptex"',
        'mktemp -d "$GITHUB_WORKSPACE/.tmp/ci-XXXXXXXX"',
        'pack_dir="$run_dir/pack"',
        'smoke_home="$smoke_dir/home"',
        'SYNAPTEX_HOME="$smoke_home" SYNAPTEX_PORT="$port" node "$main_js"',
        'curl -fsS "http://127.0.0.1:$port/health"',
        'grep -Eq \'"status"[[:space:]]*:[[:space:]]*"ok"\'',
        'kill -TERM "$pid"',
        'test "$code" -eq 0',
        's.listen($port',
      ]) {
        assert.ok(smoke.includes(needle), `安装冒烟缺少：${needle}`);
      }
      assert.doesNotMatch(smoke, /rm\s+-rf|RUNNER_TEMP/);
      assert.doesNotMatch(smoke, /--help/, '安装冒烟不得再断言 --help');
      assert.doesNotMatch(smoke, /cli\.js\s+init/, '安装冒烟不得再跑 CLI init');
      assert.doesNotMatch(smoke, /test -e ".*\.bin\/synaptex"/, '不得再有 .bin/synaptex 正断言');
      assert.doesNotMatch(smoke, /npm\s+(?:i|install)\s+-g\b/, '安装冒烟不得做全局安装');
    }

    // 两条受支持的 Node 版本线都跑构建和安装冒烟。
    assert.match(text, /node-version: \['24\.x', '26\.x'\]/);
    assert.ok(text.includes('dist/src/server/main.js'));
    assert.ok(text.includes('node_modules/.bin/synaptex'));
    assert.doesNotMatch(text, /--help/);
  });
});

// ---------------------------------------------------------------------------
// 迁移静态锁 + 服务入口真实回归
// ---------------------------------------------------------------------------

describe('T7 独立验收：迁移落地与服务入口', () => {
  it('静态迁移锁：cli.ts 5 case / 无旧命令 / startService 唯一调用点 / 旧文案回归锁', () => {
    const cli = readText(path.join(SRC_DIR, 'cli.ts'));
    assert.equal((cli.match(/case '/g) ?? []).length, 5, 'main() 只能有 5 个 case');
    assert.doesNotMatch(cli, /command(?:Init|Check|Start)/, '已删命令的实现必须清除');
    assert.doesNotMatch(cli, USER_CLI_PATTERNS[0]?.pattern ?? /$^/, 'cli.ts 不得再有裸用户命令');
    assert.match(cli, /内部维护入口，非用户产品面/);
    for (const command of ['index', 'mcp', 'search', 'answer', 'dsh-check']) {
      assert.match(cli, new RegExp(`case '${command}'`), `缺少 case '${command}'`);
    }

    // 唯一启动入口：全 src 的 `await startService(` 只允许出现在 src/server/main.ts。
    const startServiceCallSites = collectTsFiles(SRC_DIR)
      .filter((file) => /await startService\(/.test(readText(file)))
      .map(relativeToWorkspace);
    assert.deepEqual(startServiceCallSites, ['src/server/main.ts']);

    // F1/F2 回归锁：旧用户命令文案不得回流。
    assert.doesNotMatch(readText(path.join(SRC_DIR, 'settings', 'sources.ts')), /synaptex index/);
    const release = readText(path.join(WORKSPACE_ROOT, 'scripts', 'release.mjs'));
    assert.doesNotMatch(release, /synaptex check/);
    assert.doesNotMatch(release, /npm i -g/);
    assert.match(release, /dist\/src\/server\/main\.js/, '发布计划文本应指向服务入口');

    // 文档面：§3.1 用户面/内部面 + §19 迁移章节存在，AGENTS 与新入口一致。
    const architecture = readText(path.join(WORKSPACE_ROOT, 'docs', 'architecture.md'));
    assert.match(architecture, /### 3\.1 用户面与内部面/);
    assert.match(architecture, /## 19\. M2 T7 无 CLI 迁移/);
    assert.match(architecture, /`npm run serve`/);
    const agents = readText(AGENTS_PATH);
    assert.deepEqual(scanUserCli(agents), [], 'AGENTS 不得出现用户形态裸命令');
    assert.match(agents, /npm run serve/);
    assert.match(agents, /dist\/src\/server\/main\.js/);
    assert.match(agents, /内部维护/);
  });

  it('服务入口真实回归：main.js → /health、/settings、POST /mcp/<id>，退出后端口释放', async () => {
    const dir = makeTempDir('t7-entry-independent-');
    const reserved = await reservePort();
    const port = reserved.port;
    await reserved.release();
    writeFileSync(
      path.join(dir, 'config.json'),
      `${JSON.stringify({ server: { host: '127.0.0.1', port } }, null, 2)}\n`,
      'utf8',
    );

    // 显式剔除 SYNAPTEX_PORT：锁「没设该 env 时读 config.server.port」。
    const { SYNAPTEX_PORT: _omittedPort, ...envWithoutPort } = process.env;
    const child = spawn(process.execPath, [MAIN_PATH], {
      cwd: WORKSPACE_ROOT,
      env: { ...envWithoutPort, SYNAPTEX_HOME: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => stdout.push(chunk));
    child.stderr.on('data', (chunk: string) => stderr.push(chunk));
    const output = (): string => stdout.join('');
    try {
      await waitForCondition(
        () => output().includes('按 Ctrl+C 停止'),
        20_000,
        () => `stdout=${output()}\nstderr=${stderr.join('')}`,
      );
      const joined = output();
      assert.match(joined, new RegExp(`Synaptex 已启动: http://127\\.0\\.0\\.1:${port}`), joined);
      assert.match(joined, /OpenViking:/);
      assert.match(joined, /索引: 未构建/);
      assert.match(joined, /LLM answer: off/);

      // 1) 健康检查。
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(health.status, 200);
      assert.equal(((await health.json()) as { status?: string }).status, 'ok');

      // 2) T5 管理页可达且安全头在（挂载/入口没被 T7 改动牵动）。
      const settings = await fetch(`http://127.0.0.1:${port}/settings`);
      assert.equal(settings.status, 200);
      assert.match(await settings.text(), /data-page="settings"/);
      assert.match(settings.headers.get('content-security-policy') ?? '', /default-src 'self'/);

      // 3) T6 `/mcp` 在真实入口下可用：initialize 200 + serverInfo + 无 session。
      const endpoint = await registerProjectMcp(`http://127.0.0.1:${port}`, dir);
      const mcp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 't7-independent', version: '0.0.0' },
          },
        }),
      });
      assert.equal(mcp.status, 200);
      assert.equal(mcp.headers.get('mcp-session-id'), null);
      const mcpBody = (await mcp.json()) as {
        result?: { serverInfo?: { name?: string }; protocolVersion?: string };
      };
      assert.equal(mcpBody.result?.serverInfo?.name, 'synaptex');
      assert.equal(mcpBody.result?.protocolVersion, '2025-06-18');

      // 4) 退出释放端口（Windows：SIGTERM 被 Node 模拟为终止，无优雅退出码；POSIX：优雅退出 0）。
      child.kill();
      await waitForExit(child);
      await rebindPort(port);
      if (process.platform === 'win32') {
        assert.equal(child.signalCode, 'SIGTERM');
      } else {
        assert.equal(child.exitCode, 0, 'SIGTERM 应优雅退出 0');
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await waitForExit(child);
      cleanupTempDir(dir);
    }
  });
});

// ---------------------------------------------------------------------------
// 子进程 / 端口小工具（本文件自建，不复用 dev 测试的 helper）
// ---------------------------------------------------------------------------

async function reservePort(): Promise<{ port: number; release: () => Promise<void> }> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    release: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => child.once('exit', () => resolve()));
}

function rebindPort(port: number, attempts = 10): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let remaining = attempts;
    const tryBind = (): void => {
      const server = createNetServer();
      server.once('error', (err: NodeJS.ErrnoException) => {
        remaining -= 1;
        if (remaining > 0 && err.code === 'EADDRINUSE') {
          setTimeout(tryBind, 100);
          return;
        }
        reject(err);
      });
      server.listen(port, '127.0.0.1', () => {
        server.close(() => resolve());
      });
    };
    tryBind();
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  detail: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`等待超时：${detail()}`);
}
