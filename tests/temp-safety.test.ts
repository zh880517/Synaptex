/**
 * 测试/探针安全加固回归用例。
 *
 * 背景：2026-12-05 18:58 的只读审查探针把临时目录变量写成了 PowerShell 的只读自动变量
 * $HOME（大小写不敏感），赋值静默失败后 finally 递归删除了真实用户目录。
 * 本文件用真实行为断言守住：临时目录只在工作区 `.tmp/tests` 内、清理拒绝 `.tmp/tests` 之外
 * 的任何路径（含用户目录/系统临时目录/仓库内其它目录）、仓库内不再出现危险模式、
 * CLI 探针自检零副作用。
 *
 * 本文件自身对本仓库静态扫描豁免（它必须引用 `homedir()` / `tmpdir()` 才能做拒绝断言）。
 * 安全写法要求：真实用户目录/系统临时目录**只**用于纯判定断言或作为注入 remover 的 spy 入参，
 * 绝不交给默认 remover（即绝不发起真实删除）。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  TEMP_ROOT,
  WORKSPACE_ROOT,
  cleanupTempDir,
  isInsideWorkspace,
  makeTempDir,
} from './helpers/tmp.js';
import type { TempDirRemover } from './helpers/tmp.js';

const SELF_FILE = path.join(WORKSPACE_ROOT, 'tests', 'temp-safety.test.ts');

/** 安全扫描根目录（存在才扫）。 */
const SCAN_ROOTS = ['src', 'tests', 'scripts', 'eval', 'web', 'profiles'] as const;

/** 扫描的源码扩展名。 */
const SCAN_EXTENSIONS = /\.(?:ts|mjs|js|ps1|sh|cmd|bat)$/;

/** tests/ 下禁止直接使用用户目录/系统临时目录 API 或读取这类环境变量。 */
const TEST_PATTERNS: RegExp[] = [
  /\btmpdir\s*\(/,
  /\bhomedir\s*\(/,
  /\bprocess\.env\.(?:TEMP|TMP|USERPROFILE|HOME)\b/,
];

/** 所有扫描文件都禁止的危险删除/覆盖模式（PowerShell 与 shell）。 */
const ALL_FILE_PATTERNS: RegExp[] = [
  /\$home\s*=/i,
  /Remove-Item[^\r\n]*\$home\b/i,
  /Remove-Item[^\r\n]*(?:USERPROFILE|C:\\Users\\)/i,
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:~|\$HOME|\$home)(?![\w$])/,
  /Remove-Item[^\r\n]*\$env:(?:TEMP|TMP)\b/i,
];

/**
 * 纯扫描函数：给定相对路径与文本，返回全部命中 `文件:行号: 模式`。
 * tests/ 目录额外叠加 TEST_PATTERNS；其它目录只检查 ALL_FILE_PATTERNS。
 */
export function scanSourceText(relativePath: string, text: string): string[] {
  const normalized = relativePath.split(path.sep).join('/');
  const inTests = normalized.startsWith('tests/');
  const patterns = inTests ? [...TEST_PATTERNS, ...ALL_FILE_PATTERNS] : ALL_FILE_PATTERNS;
  const hits: string[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const pattern of patterns) {
      if (pattern.test(line)) hits.push(`${normalized}:${index + 1}: ${String(pattern)}`);
    }
  });
  return hits;
}

/** 递归收集扫描根下的源码文件；跳过 node_modules/dist/.tmp/.git。 */
function collectSourceFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.tmp' || entry.name === '.git') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectSourceFiles(full, out);
    else if (entry.isFile() && SCAN_EXTENSIONS.test(entry.name)) out.push(full);
  }
}

test('makeTempDir：落在 .tmp/tests 下，cleanupTempDir 可删除（含嵌套 parent）', () => {
  const dir = makeTempDir('x-');
  let nested: string | undefined;
  try {
    assert.equal(existsSync(dir), true, `临时目录未创建: ${dir}`);
    assert.equal(isInsideWorkspace(dir), true, `临时目录必须在工作区内: ${dir}`);
    const relative = path.relative(TEMP_ROOT, dir);
    assert.equal(relative === '' || path.isAbsolute(relative) || relative.startsWith('..'), false, `应在 ${TEMP_ROOT} 之下: ${relative}`);

    nested = makeTempDir('y-', dir);
    assert.equal(path.dirname(nested), path.resolve(dir), `parent 生效: ${nested}`);
  } finally {
    if (nested !== undefined) cleanupTempDir(nested);
    cleanupTempDir(dir);
  }
  assert.equal(existsSync(dir), false, `cleanupTempDir 后目录应消失: ${dir}`);
});

test('makeTempDir：非法 prefix / parent 一律拒绝且不创建', () => {
  for (const badPrefix of ['', '.', '..', '../escape-', 'a/b-', 'a\\b-', 'nul\0byte-']) {
    assert.throws(() => makeTempDir(badPrefix), /makeTempDir prefix/, `应拒绝 prefix=${JSON.stringify(badPrefix)}`);
  }
  for (const badParent of [WORKSPACE_ROOT, path.join(WORKSPACE_ROOT, 'src'), TEMP_ROOT]) {
    assert.throws(
      () => makeTempDir('x-', badParent),
      /必须严格位于测试临时目录根/,
      `应拒绝 parent=${badParent}`,
    );
  }
});

test('cleanupTempDir：外部/仓库内/根目录一律拒绝删除且不调用删除器', () => {
  const home = homedir();
  const temp = tmpdir();
  const parent = path.dirname(WORKSPACE_ROOT);
  const repoSource = path.join(WORKSPACE_ROOT, 'src');

  // 注入 spy：只记录，不做任何删除。守卫回归时这里会暴露出“发起过删除”，但不会真删。
  const removed: string[] = [];
  const spy: TempDirRemover = (target) => {
    removed.push(target);
  };

  const targets = [home, temp, parent, repoSource, TEMP_ROOT];
  for (const target of targets) {
    assert.throws(() => cleanupTempDir(target, spy), /拒绝删除/, `应拒绝删除: ${target}`);
  }

  // 证明没有发起任何删除（removed 为空），且存在的目标仍然存在。
  assert.equal(removed.length, 0, `不应发起任何删除，实际收到: ${removed.join(', ')}`);
  for (const target of [home, temp, parent, repoSource]) {
    assert.equal(existsSync(target), true, `目标不得被删除: ${target}`);
  }

  // 纯判定断言：工作区外目标为 false；工作区内目录为 true（但删除能力只到 TEMP_ROOT）。
  assert.equal(isInsideWorkspace(home), false);
  assert.equal(isInsideWorkspace(temp), false);
  assert.equal(isInsideWorkspace(parent), false);
  assert.equal(isInsideWorkspace(repoSource), true);
  assert.equal(isInsideWorkspace(TEMP_ROOT), true);
});

test('cleanupTempDir：合法目标交给注入删除器，默认删除器才真正删除', () => {
  const dir = makeTempDir('spy-');
  const removed: string[] = [];
  try {
    const spy: TempDirRemover = (target) => {
      removed.push(target);
    };
    cleanupTempDir(dir, spy);
    assert.deepEqual(removed, [path.resolve(dir)], '注入删除器应收到解析后的绝对路径');
    assert.equal(existsSync(dir), true, '注入 spy 时不应真正删除');
  } finally {
    cleanupTempDir(dir);
  }
  assert.equal(existsSync(dir), false, '默认删除器应真正删除');
});

test('安全扫描器：危险样本精确命中 文件:行号，干净样本零命中', () => {
  // 危险样本（拼接/字面量，本文件整体豁免扫描，不会自我误判）。
  const dangerousTestsText = [
    'const d = tmpdir();',
    'const h = homedir();',
    'const t = process.env.TEMP;',
    '$home = Join-Path $env:TEMP synaptex',
    'Remove-Item -Force -Recurse $home',
    'Remove-Item -Recurse C:\\Users\\admin\\x',
    'rm -rf ~',
  ].join('\n');
  const testHits = scanSourceText('tests/example.test.ts', dangerousTestsText);
  assert.equal(testHits.length, 7, `危险样本应全部命中: ${JSON.stringify(testHits)}`);
  assert.deepEqual(
    testHits.map((hit) => hit.split(':')[1]),
    ['1', '2', '3', '4', '5', '6', '7'],
    `命中行号应精确: ${JSON.stringify(testHits)}`,
  );
  for (const hit of testHits) assert.match(hit, /^tests\/example\.test\.ts:\d+: /);

  const dangerousScriptText = [
    '$env:PROBE = "x"',
    'Remove-Item -Recurse -Force $env:TEMP\\synaptex',
    'rm -rf $HOME',
  ].join('\n');
  const scriptHits = scanSourceText('scripts/example.ps1', dangerousScriptText);
  assert.deepEqual(
    scriptHits.map((hit) => hit.split(':')[1]),
    ['2', '3'],
    `脚本危险样本应命中: ${JSON.stringify(scriptHits)}`,
  );

  // 干净样本：使用 makeTempDir / $probeDir 命名，不应命中任何模式。
  const cleanText = [
    'const d = makeTempDir("synaptex-clean-");',
    'const e = process.env.SYNAPTEX_HOME;',
    'Remove-Item -Recurse -Force $probeDir',
  ].join('\n');
  assert.deepEqual(scanSourceText('tests/clean.test.ts', cleanText), [], '干净样本不应命中');
});

test('仓库静态扫描：当前仓库源码 0 命中（不变量：命中即失败）', () => {
  const files: string[] = [];
  for (const name of SCAN_ROOTS) {
    collectSourceFiles(path.join(WORKSPACE_ROOT, name), files);
  }

  const failures: string[] = [];
  for (const file of files) {
    if (path.resolve(file) === path.resolve(SELF_FILE)) continue;
    const relative = path.relative(WORKSPACE_ROOT, file).split(path.sep).join('/');
    failures.push(...scanSourceText(relative, readFileSync(file, 'utf8')));
  }

  if (failures.length > 0) assert.fail(`发现危险模式：\n${failures.join('\n')}`);
});

test('scripts/cli-probe.mjs：--self-test 通过且零副作用', () => {
  const probeParent = path.join(WORKSPACE_ROOT, '.tmp', 'cli-probe');
  const snapshot = () => ({
    probeEntries: existsSync(probeParent) ? readdirSync(probeParent).sort() : [],
    tempSynaptexEntries: readdirSync(tmpdir())
      .filter((name) => /^synaptex-/.test(name))
      .sort(),
    homeExists: existsSync(homedir()),
  });

  const before = snapshot();
  const result = spawnSync(
    process.execPath,
    [path.join(WORKSPACE_ROOT, 'scripts', 'cli-probe.mjs'), '--self-test'],
    { cwd: WORKSPACE_ROOT, encoding: 'utf8' },
  );
  const after = snapshot();

  assert.equal(result.status, 0, `self-test 退出码非 0\nstdout=${result.stdout}\nstderr=${result.stderr}`);
  assert.match(result.stdout, /SELFTEST OK/);
  assert.deepEqual(after, before, '--self-test 不得创建/删除任何条目');
  assert.equal(after.homeExists, true, '用户主目录必须仍然存在');
});

test('.gitignore：忽略工作区临时目录 .tmp/', () => {
  const lines = readFileSync(path.join(WORKSPACE_ROOT, '.gitignore'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim());
  assert.ok(lines.includes('.tmp/'), '.gitignore 应包含 `.tmp/` 行');
});
