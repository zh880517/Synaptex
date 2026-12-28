/**
 * T7 包面与用户面契约（静态 + 真实进程）。
 *
 * 断言「已落地」的事实而不是形状：`package.json` 无用户 bin/旧 scripts、`files` 白名单未缩水、
 * README 用户章节零裸命令、已删命令真实 exit 2、AGENTS 与新入口一致。
 * 第 5 例会 spawn 已删命令：**必须**带 `SYNAPTEX_HOME=makeTempDir()`（若命令意外复活，
 * `init` 会写数据目录 —— 绝不能指到真实用户目录）。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, cpSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const PACKAGE_PATH = path.join(WORKSPACE_ROOT, 'package.json');
const README_PATH = path.join(WORKSPACE_ROOT, 'README.md');
const AGENTS_PATH = path.join(WORKSPACE_ROOT, 'AGENTS.md');
const CLI_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'cli.js');

it('release 清单逐一要求两个页面和全部 Web 依赖，不能由同名 .map 代替', async () => {
  const script = pathToFileURL(path.join(WORKSPACE_ROOT, 'scripts/release.mjs'));
  const { evaluatePackManifest } = await import(script.href);
  const assets = readdirSync(path.join(WORKSPACE_ROOT, 'web')).filter(name => /\.(js|html|svg|css)$/.test(name));
  const files = assets.map(name => ({ path: 'web/' + name }));
  for (const asset of files) {
    const broken = files.map(file => file === asset ? { path: file.path + '.map' } : file);
    assert.deepEqual(evaluatePackManifest({ files: broken }).missing.filter((name: string) => name.startsWith('web/')), [asset.path]);
  }
});

it('release check fails when main.js is missing even if main.js.map is present', () => {
  const dir = makeTempDir('release-missing-entry-');
  try {
    for (const item of ['package.json','README.md','LICENSE','NOTICE','CHANGELOG.md','deploy','tray-host','profiles','web','dist/src']) {
      cpSync(path.join(WORKSPACE_ROOT, item), path.join(dir, item), {
        recursive: true, filter: file => file !== path.join(WORKSPACE_ROOT, 'dist/src/server/main.js'),
      });
    }
    cpSync(path.join(WORKSPACE_ROOT, 'scripts', 'windows'), path.join(dir, 'scripts', 'windows'), { recursive: true });
    const run = spawnSync(process.execPath, ['scripts/release.mjs','--check','--skip-build','--root',dir],
      { cwd: WORKSPACE_ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /FAIL[^\n]*dist\/src\/server\/main\.js/);
  } finally { cleanupTempDir(dir); }
});

interface PackageJson {
  name?: string;
  version?: string;
  bin?: unknown;
  engines?: { node?: string };
  files?: string[];
  scripts?: Record<string, string>;
}

function readPackage(): PackageJson {
  return JSON.parse(readFileSync(PACKAGE_PATH, 'utf8')) as PackageJson;
}

/** README 里禁止出现的用户 CLI 形态（逐行匹配；`node dist/src/cli.js <cmd>` 内部形态放行）。
 *  `\b` 前缀刻意覆盖**反引号内/句中**的裸命令（如 `` `synaptex start` ``、「请运行 synaptex check」），
 *  同时不误伤 `@synaptex/cli`（`/` 不是 `\s`）与 `synaptex_answer`（`_` 不是 `\s`）。 */
const FORBIDDEN_README_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  {
    label: '裸 synaptex 命令',
    pattern: /\bsynaptex\s+(init|index|check|search|answer|start|mcp|dsh-check)\b/,
  },
  { label: 'npm 全局安装', pattern: /\bnpm (i|install) -g\b/ },
  { label: 'npx synaptex', pattern: /\bnpx\s+synaptex\b/ },
  { label: 'node_modules/.bin', pattern: /node_modules\/\.bin/ },
];

/** 逐行扫描文本，返回违规行（`行号 [原因] 行内容`）。 */
function findForbiddenCliLines(text: string): string[] {
  const violations: string[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    for (const { label, pattern } of FORBIDDEN_README_PATTERNS) {
      if (pattern.test(line)) violations.push(`${index + 1} [${label}] ${line.trim()}`);
    }
  }
  return violations;
}

describe('T7 包面与用户面契约', () => {
  it('package.json：无用户 bin、无 check/start scripts，serve 指向服务入口', () => {
    const pkg = readPackage();
    assert.equal('bin' in pkg, false, '包内不得再有用户 bin');
    assert.equal(pkg.scripts?.check, undefined, '`check` 命令已删除');
    assert.equal(pkg.scripts?.start, undefined, '`start` 命令已删除');
    assert.equal(pkg.scripts?.serve, 'node dist/src/server/main.js', '服务入口唯一');
    // 内部维护命令仍可用（不是删光 script）。
    assert.equal(pkg.scripts?.search, 'node dist/src/cli.js search');
    assert.equal(pkg.scripts?.index, 'node dist/src/cli.js index');
  });

  it('package.json：files 白名单未缩水（release.mjs 契约）', () => {
    const pkg = readPackage();
    const files = pkg.files ?? [];
    for (const required of ['dist', '!dist/tests', 'profiles', 'web', 'tray-host', 'deploy', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE']) {
      assert.ok(files.includes(required), `files 缺少 ${required}：${JSON.stringify(files)}`);
    }
  });

  it('package.json：包身份不变量（name/engines；不硬编码 version）', () => {
    const pkg = readPackage();
    assert.equal(pkg.name, '@synaptex/cli');
    assert.equal(pkg.engines?.node, '>=24.9.0 <25 || >=26.0.0 <27');
    assert.equal(typeof pkg.version, 'string');
  });

  it('README：用户章节零裸 CLI 命令（正则 0 命中）', () => {
    const violations = findForbiddenCliLines(readFileSync(README_PATH, 'utf8'));
    assert.deepEqual(violations, [], `README 不得出现用户 CLI 形态：\n${violations.join('\n')}`);
  });

  it('README 扫描器自检：反引号内/句中裸命令均命中，内部形态与相近形态不误伤', () => {
    const badSamples = [
      'synaptex check',
      '  请运行 synaptex start 后再试',
      '先跑 synaptex index 再检索',
      '`synaptex start`',
      '`synaptex index`',
      'npm install -g @synaptex/cli',
      'npx synaptex search q',
      './node_modules/.bin/synaptex',
    ];
    for (const sample of badSamples) {
      assert.notDeepEqual(findForbiddenCliLines(sample), [], `扫描器应命中：${sample}`);
    }
    const goodSamples = [
      'node dist/src/cli.js check',
      'npm run serve',
      'MCP 客户端指向 http://127.0.0.1:4318/mcp',
      '包内无 `synaptex` 可执行入口',
      'POST /api/index/rebuild',
      '@synaptex/cli',
      'synaptex_answer 工具',
    ];
    for (const sample of goodSamples) {
      assert.deepEqual(findForbiddenCliLines(sample), [], `扫描器不应命中：${sample}`);
    }
  });

  it('README：保留「内部维护，非用户入口」段且只给 node dist/src/cli.js 形态', () => {
    const text = readFileSync(README_PATH, 'utf8');
    assert.match(text, /内部维护，非用户入口/);
    const internalSection = text.split('## 内部维护命令')[1] ?? '';
    assert.notEqual(internalSection, '', 'README 必须有「内部维护命令」小节');
    for (const command of ['index', 'search', 'answer', 'mcp', 'dsh-check']) {
      assert.ok(
        internalSection.includes(`node dist/src/cli.js ${command}`),
        `内部维护小节缺少 node dist/src/cli.js ${command}`,
      );
    }
  });

  it('已迁移命令已下线：init/check/start 均 exit 2 且不写数据目录', () => {
    const synaptexHome = makeTempDir('t7-package-surface-');
    try {
      for (const command of ['init', 'check', 'start'] as const) {
        const run = spawnSync(process.execPath, [CLI_PATH, command], {
          cwd: WORKSPACE_ROOT,
          encoding: 'utf8',
          env: { ...process.env, SYNAPTEX_HOME: synaptexHome },
        });
        assert.equal(run.status, 2, `${command} 应 exit 2：${run.stderr}`);
        assert.match(run.stderr ?? '', /未知命令/, `${command} 应报未知命令：${run.stderr}`);
        assert.equal((run.stdout ?? '').trim(), '', `${command} 不得输出到 stdout`);
        // 新 USAGE 必须是内部形态（证明命令真删、不是别名转内部）。
        assert.match(run.stderr ?? '', /node dist\/src\/cli\.js/);
        assert.match(run.stderr ?? '', /内部维护/);
      }
      // 真实副作用断言：已删命令必须在写任何数据目录文件之前就 exit 2。
      assert.deepEqual(readdirSync(synaptexHome), [], '已删命令不得写数据目录');
    } finally {
      cleanupTempDir(synaptexHome);
    }
  });

  it('AGENTS.md：门禁段与新入口一致（服务入口 + 探针 + 内部命令）', () => {
    const text = readFileSync(AGENTS_PATH, 'utf8');
    assert.match(text, /无用户 CLI/);
    assert.match(text, /npm run serve/);
    assert.match(text, /dist\/src\/server\/main\.js/);
    assert.match(text, /cli-probe\.mjs/);
    assert.match(text, /node dist\/src\/cli\.js index \| search/);
  });
});
