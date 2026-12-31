#!/usr/bin/env node
/**
 * 安全 CLI 探针（替代 2026-12-05 事故里的内联 PowerShell 探针）。
 *
 * 硬规则：
 * - 所有临时文件只落 `<repo>/.tmp/cli-probe/`；不创建/不删除工作区外的任何路径。
 * - 写入/删除前一律经过**严格探针根**判定（必须严格位于 `.tmp/cli-probe` 之下，
 *   探针根本身也拒绝）；守卫失败 exit 1 且不删除。
 * - 不依赖构建产物以外的环境；`--self-test` 完全不创建、不删除任何东西。
 *
 * 用法：
 *   node scripts/cli-probe.mjs --self-test   # 守卫自检（CI/测试门禁用）
 *   node scripts/cli-probe.mjs               # 跑 3 条只读 CLI 探针，输出 JSON 摘要
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = '@synaptex/cli';

function findWorkspaceRoot(startDir) {
  let current = path.resolve(startDir);
  for (;;) {
    const packageFile = path.join(current, 'package.json');
    if (existsSync(packageFile)) {
      try {
        const parsed = JSON.parse(readFileSync(packageFile, 'utf8'));
        if (parsed.name === PACKAGE_NAME) return current;
      } catch {
        // 损坏的 package.json 不认，继续向上。
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`找不到 name=${PACKAGE_NAME} 的 package.json（起点: ${path.resolve(startDir)}）`);
    }
    current = parent;
  }
}

const WORKSPACE_ROOT = findWorkspaceRoot(path.dirname(fileURLToPath(import.meta.url)));
const TMP_ROOT = path.join(WORKSPACE_ROOT, '.tmp');
const PROBE_PARENT = path.join(TMP_ROOT, 'cli-probe');
const CLI_PATH = path.join(WORKSPACE_ROOT, 'dist', 'src', 'cli.js');

/** 解析后 target 是否**严格**位于 root 之下（不包含 root 本身，也不允许 `..` 逃逸/异盘）。 */
function isStrictlyInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '') return false;
  if (path.isAbsolute(relative)) return false;
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false;
  return true;
}

function physicalPath(target) {
  let current = path.resolve(target);
  const suffix = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return path.join(real, ...suffix.reverse());
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

function assertSafeProbeParent() {
  const workspace = physicalPath(WORKSPACE_ROOT);
  const tmpRoot = physicalPath(TMP_ROOT);
  const probeParent = physicalPath(PROBE_PARENT);
  if (!isStrictlyInside(workspace, tmpRoot) || !isStrictlyInside(tmpRoot, probeParent)) {
    throw new Error(`探针根不能通过符号链接离开工作区：${PROBE_PARENT}；实际=${probeParent}`);
  }
  return probeParent;
}

function assertStrictlyInside(root, target, label) {
  const resolved = path.resolve(target);
  if (!isStrictlyInside(root, resolved)) {
    throw new Error(`${label} 必须严格位于 ${root} 之下：目标=${resolved}`);
  }
  const physicalRoot = physicalPath(root);
  const physicalTarget = physicalPath(resolved);
  if (!isStrictlyInside(physicalRoot, physicalTarget)) {
    throw new Error(`${label} 不能通过符号链接离开 ${root}：目标=${resolved}；实际=${physicalTarget}`);
  }
  return resolved;
}

/** 探针路径的统一边界：只允许严格位于 `<repo>/.tmp/cli-probe` 之下。 */
function assertInsideProbeParent(target, label = 'probe path') {
  return assertStrictlyInside(PROBE_PARENT, target, label);
}

function expectRejected(label, target) {
  let rejected = false;
  try {
    assertInsideProbeParent(target, label);
  } catch {
    rejected = true;
  }
  if (!rejected) throw new Error(`路径守卫未拒绝 ${label}: ${target}`);
  return label;
}

const PROBE_CONFIG = {
  sources: [
    {
      id: 'probe',
      baseUrl: 'http://127.0.0.1:1',
      kbUri: 'viking://kb/probe',
      project: 'mltrunk',
      scope: 'project',
      enabled: true,
    },
  ],
};

// 三条只读 CLI 探针。expected 只是给人工/agent 复核的参考（记录当前 M1.2 校验面），不作为退出码。
const PROBE_CASES = [
  {
    name: 'unknown-project',
    args: ['search', '--project', 'unknown-project', '技能施法'],
    expectedExit: 0,
    expectedText: 'no source for project/scopes',
  },
  {
    name: 'scopes-global',
    args: ['search', '--scopes', 'global', '技能施法'],
    expectedExit: 0,
    expectedText: 'no source for project/scopes',
  },
  {
    name: 'scopes-invalid',
    args: ['search', '--scopes', 'project,bad', '技能施法'],
    expectedExit: 2,
    expectedText: '--scopes 需为 project,global 的组合',
  },
];

function tail(text, limit = 2_000) {
  const value = typeof text === 'string' ? text : '';
  return value.length <= limit ? value : value.slice(value.length - limit);
}

/** 守卫自检：不创建、不删除任何东西。 */
function runSelfTest() {
  const rejected = [
    expectRejected('os.homedir()', homedir()),
    expectRejected('os.tmpdir()', tmpdir()),
    expectRejected('path.dirname(WORKSPACE_ROOT)', path.dirname(WORKSPACE_ROOT)),
    expectRejected('path.join(WORKSPACE_ROOT, "src")', path.join(WORKSPACE_ROOT, 'src')),
    expectRejected('probe parent 本身', PROBE_PARENT),
  ];
  // 探针根必须严格落在 .tmp 之下；候选目录必须严格落在探针根之下。
  assertSafeProbeParent();
  assertStrictlyInside(TMP_ROOT, PROBE_PARENT, 'probe parent');
  const candidate = path.join(PROBE_PARENT, 'cli-probe-selftest-candidate');
  assertInsideProbeParent(candidate, 'probeHome candidate');
  for (const label of rejected) console.log(`守卫拒绝 OK: ${label}`);
  console.log(`WORKSPACE_ROOT=${WORKSPACE_ROOT}`);
  console.log('SELFTEST OK');
}

function runCliCase(probeHome, probeCase) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...probeCase.args], {
    cwd: WORKSPACE_ROOT,
    env: { ...process.env, SYNAPTEX_HOME: probeHome },
    encoding: 'utf8',
  });
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  const combined = `${stdout}\n${stderr}`;
  return {
    name: probeCase.name,
    args: probeCase.args,
    status: result.status,
    expectedExit: probeCase.expectedExit,
    expectedText: probeCase.expectedText,
    matchesExpected: result.status === probeCase.expectedExit && combined.includes(probeCase.expectedText),
    stdoutTail: tail(stdout),
    stderrTail: tail(stderr),
    spawnError: result.error ? String(result.error.message ?? result.error) : undefined,
  };
}

function runProbe() {
  if (!existsSync(CLI_PATH)) {
    console.error(`dist/src/cli.js 不存在（${CLI_PATH}），请先 npm run build`);
    process.exitCode = 1;
    return;
  }

  // 探针父目录：先断言严格在 .tmp 之下，再创建。
  assertSafeProbeParent();
  mkdirSync(PROBE_PARENT, { recursive: true });
  assertSafeProbeParent();
  let probeHome;
  try {
    probeHome = assertInsideProbeParent(mkdtempSync(path.join(PROBE_PARENT, 'cli-probe-')), 'probeHome');
    writeFileSync(
      path.join(probeHome, 'config.json'),
      `${JSON.stringify(PROBE_CONFIG, null, 2)}\n`,
      'utf8',
    );
    const results = PROBE_CASES.map((probeCase) => runCliCase(probeHome, probeCase));
    const mismatches = results.filter((item) => !item.matchesExpected).map((item) => item.name);
    console.log(JSON.stringify({ probeHome, results, mismatches }, null, 2));
    if (mismatches.length > 0) {
      console.error(`探针结果与预期参考不一致（仅提示，不影响退出码）: ${mismatches.join(', ')}`);
    }
  } finally {
    if (probeHome) {
      // 删除前再次断言：只有严格位于 .tmp/cli-probe 之下的路径才允许删除。
      assertInsideProbeParent(probeHome, 'cleanup probeHome');
      if (lstatSync(probeHome).isSymbolicLink()) throw new Error(`拒绝删除符号链接形式的 probeHome：${probeHome}`);
      rmSync(probeHome, { recursive: true, force: true });
    }
  }
}

try {
  if (process.argv.slice(2).includes('--self-test')) runSelfTest();
  else runProbe();
} catch (error) {
  console.error(`cli-probe 失败: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
