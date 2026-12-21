/**
 * 本地部署/更新工具契约（Windows 用户级脚本）：
 * - 静态：文件齐全、UTF-8 BOM（Windows PowerShell 5.1 中文解析）、PS 5.1 语法解析零错误、无 PS7-only 语法/注册表写入；
 * - 行为（仅 Windows + PowerShell）：点源 deploy-common.ps1 后验证路径守卫、快捷方式归属、真实健康检查与退出码。
 *
 * 不调用 npm install、不触碰用户目录：所有临时文件都用 makeTempDir 落在 .tmp/tests 下。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKSPACE_ROOT, cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const DEPLOY_DIR = path.join(WORKSPACE_ROOT, 'deploy');
const COMMON = path.join(DEPLOY_DIR, 'deploy-common.ps1');
const SCRIPTS = ['deploy-common.ps1', 'install.ps1', 'update.ps1', 'uninstall.ps1', 'status.ps1'];
const DEPLOY_README = path.join(DEPLOY_DIR, 'README.md');
const ROOT_README = path.join(WORKSPACE_ROOT, 'README.md');

interface Shell {
  cmd: string;
  args: string[];
}

function findPowerShell(): Shell | null {
  const candidates = process.platform === 'win32' ? ['powershell.exe', 'pwsh'] : ['pwsh', 'powershell'];
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (probe.error === undefined && probe.status === 0) return { cmd, args: ['-NoProfile', '-NonInteractive'] };
  }
  return null;
}

function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** 用给定 shell 运行一个临时 .ps1 驱动（只允许写入本测试自己的临时目录）。 */
function runPsDriver(shell: Shell, content: string, env: NodeJS.ProcessEnv = process.env): { status: number | null; stdout: string; stderr: string } {
  const dir = makeTempDir('deploy-tools-driver-');
  try {
    const driver = path.join(dir, 'driver.ps1');
    writeFileSync(driver, content, 'utf8');
    const run = spawnSync(
      shell.cmd,
      [...shell.args, '-ExecutionPolicy', 'Bypass', '-File', driver],
      { cwd: WORKSPACE_ROOT, encoding: 'utf8', timeout: 90_000, env },
    );
    return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
  } finally {
    cleanupTempDir(dir);
  }
}

function parseJsonOutput<T>(run: { status: number | null; stdout: string; stderr: string }): T {
  assert.equal(run.status, 0, `PowerShell driver exit ${String(run.status)}: ${run.stderr}\n${run.stdout}`);
  const lastLine = run.stdout.trim().split(/\r?\n/).filter((line) => line.trim().startsWith('{')).pop();
  assert.ok(lastLine, `PowerShell driver 没有 JSON 输出：stdout=${run.stdout}\nstderr=${run.stderr}`);
  return JSON.parse(lastLine) as T;
}

const shell = findPowerShell();

describe('deploy 工具静态契约', () => {
  it('五份脚本 + deploy/README.md 存在且非空', () => {
    for (const name of SCRIPTS) {
      const file = path.join(DEPLOY_DIR, name);
      assert.equal(existsSync(file), true, `缺少 deploy/${name}`);
      assert.ok(statSync(file).size > 500, `deploy/${name} 过小（疑似占位）`);
    }
    assert.ok(statSync(DEPLOY_README).size > 1000, 'deploy/README.md 过小');
  });

  it('所有 .ps1 为 UTF-8 BOM（Windows PowerShell 5.1 读取中文不依赖系统代码页）', () => {
    for (const name of SCRIPTS) {
      const bytes = readFileSync(path.join(DEPLOY_DIR, name));
      assert.deepEqual([bytes[0], bytes[1], bytes[2]], [0xef, 0xbb, 0xbf], `deploy/${name} 缺 UTF-8 BOM`);
    }
  });

  it('PowerShell 5.1 解析零错误（未找到 PowerShell 时跳过）', (t) => {
    if (shell === null) {
      t.skip('未找到 PowerShell');
      return;
    }
    const quoted = SCRIPTS.map((name) => psQuote(path.join(DEPLOY_DIR, name))).join(',');
    const command = [
      '$bad = 0;',
      `foreach ($p in @(${quoted})) {`,
      '  $e = $null; $t = $null;',
      '  [void][System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$t, [ref]$e);',
      '  if ($e.Count -gt 0) { $bad = 1; Write-Output ("PARSE_FAIL " + $p); $e | Select-Object -First 3 | ForEach-Object { Write-Output ("L" + $_.Extent.StartLineNumber + ": " + $_.Message) } }',
      '}',
      'exit $bad',
    ].join(' ');
    const run = spawnSync(shell.cmd, [...shell.args, '-ExecutionPolicy', 'Bypass', '-Command', command], {
      cwd: WORKSPACE_ROOT,
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(run.status, 0, `${run.stdout ?? ''}\n${run.stderr ?? ''}`);
  });

  it('无 PS7-only 语法、无注册表写入、无按名杀进程', () => {
    for (const name of SCRIPTS) {
      const text = readFileSync(path.join(DEPLOY_DIR, name), 'utf8');
      assert.doesNotMatch(text, /\?\?/, `${name} 不得使用 ?? 运算符`);
      assert.doesNotMatch(text, /\?\./, `${name} 不得使用 ?. 空安全访问`);
      assert.doesNotMatch(text, /-Parallel\b/, `${name} 不得使用 -Parallel`);
      assert.doesNotMatch(text, /\$PSStyle\b/, `${name} 不得使用 $PSStyle`);
      for (const pattern of [/HKCU:/, /HKLM:/, /Registry::/, /New-ItemProperty/, /Set-ItemProperty/, /reg\s+add/i, /RegWrite/i]) {
        assert.doesNotMatch(text, pattern, `${name} 不得写注册表：${String(pattern)}`);
      }
      assert.doesNotMatch(text, /Stop-Process\s+-Name/i, `${name} 不得按进程名杀进程`);
      assert.doesNotMatch(text, /taskkill/i, `${name} 不得使用 taskkill`);
    }
  });

  it('部署/更新/卸载/状态入口与文档关键词齐全', () => {
    const install = readFileSync(path.join(DEPLOY_DIR, 'install.ps1'), 'utf8');
    const update = readFileSync(path.join(DEPLOY_DIR, 'update.ps1'), 'utf8');
    const common = readFileSync(COMMON, 'utf8');
    const readme = readFileSync(DEPLOY_README, 'utf8');
    const rootReadme = readFileSync(ROOT_README, 'utf8');
    for (const needle of ['-Package', '-InstallDir', 'Test-SynaptexRuntimeHealth', 'New-SynaptexShortcut', 'SynaptexMarkerName']) {
      assert.ok(install.includes(needle), `install.ps1 缺 ${needle}`);
    }
    for (const needle of ['Stop-SynaptexInstalledRuntime', 'Restore-SynaptexDataDir', '备份', '回滚', '.backups', 'Test-SynaptexRuntimeHealth']) {
      assert.ok(update.includes(needle), `update.ps1 缺 ${needle}`);
    }
    for (const needle of ['Test-SynaptexShortcutOwned', 'Remove-SynaptexOwnedInstallDir', 'synaptex-install.json', 'Test-SynaptexRuntimeHealth']) {
      assert.ok(common.includes(needle), `deploy-common.ps1 缺 ${needle}`);
    }
    for (const needle of ['install.ps1', 'update.ps1', 'uninstall.ps1', 'status.ps1', '-Autostart', '-PurgeData', '备份', '回滚', '健康检查', '首次']) {
      assert.ok(readme.includes(needle), `deploy/README.md 缺 ${needle}`);
    }
    assert.match(rootReadme, /deploy[\\/]install\.ps1/);
    assert.match(rootReadme, /deploy[\\/]update\.ps1/);
  });
});

describe('deploy 工具函数级行为（仅 Windows + PowerShell）', () => {
  it('路径守卫：绝对路径规范化、拒绝相对路径与磁盘根、快捷方式命名', (t) => {
    if (process.platform !== 'win32' || shell === null) {
      t.skip('仅 Windows PowerShell 运行');
      return;
    }
    const base = makeTempDir('deploy-tools-paths-');
    try {
      const target = path.join(base, 'install');
      const shortcutDir = path.join(base, 'shortcuts');
      const driver = [
        `$ErrorActionPreference = 'Stop'`,
        `. ${psQuote(COMMON)}`,
        '$out = [ordered]@{}',
        `$out.install = Resolve-SynaptexInstallDir -InstallDir ${psQuote(target)}`,
        `$out.startupPath = Get-SynaptexShortcutPath -Kind Startup -Dir ${psQuote(shortcutDir)}`,
        '$out.relRejected = $false',
        'try { [void](Resolve-SynaptexInstallDir -InstallDir "relative\\install"); } catch { $out.relRejected = $true }',
        '$out.rootRejected = $false',
        'try { [void](Resolve-SynaptexInstallDir -InstallDir ($env:SystemDrive + "\\")); } catch { $out.rootRejected = $true }',
        '$out | ConvertTo-Json -Compress',
      ].join('\n');
      const result = parseJsonOutput<{ install: string; startupPath: string; relRejected: boolean; rootRejected: boolean }>(
        runPsDriver(shell, driver),
      );
      assert.equal(result.install.toLowerCase(), target.toLowerCase());
      assert.equal(path.basename(result.startupPath), 'Synaptex 托盘.lnk');
      assert.equal(result.relRejected, true);
      assert.equal(result.rootRejected, true);
    } finally {
      cleanupTempDir(base);
    }
  });

  it('数据目录优先级：显式 -DataDir > SYNAPTEX_HOME，且不被其他环境覆盖', (t) => {
    if (process.platform !== 'win32' || shell === null) {
      t.skip('仅 Windows PowerShell 运行');
      return;
    }
    const base = makeTempDir('deploy-tools-data-');
    try {
      const envDir = path.join(base, 'from-env');
      const explicitDir = path.join(base, 'explicit');
      const driver = [
        `$ErrorActionPreference = 'Stop'`,
        `. ${psQuote(COMMON)}`,
        '$out = [ordered]@{}',
        '$out.envDefault = Resolve-SynaptexDataDir -DataDir ""',
        `$out.explicit = Resolve-SynaptexDataDir -DataDir ${psQuote(explicitDir)}`,
        '$out | ConvertTo-Json -Compress',
      ].join('\n');
      const result = parseJsonOutput<{ envDefault: string; explicit: string }>(
        runPsDriver(shell, driver, { ...process.env, SYNAPTEX_HOME: envDir }),
      );
      assert.equal(result.envDefault.toLowerCase(), envDir.toLowerCase());
      assert.equal(result.explicit.toLowerCase(), explicitDir.toLowerCase());
    } finally {
      cleanupTempDir(base);
    }
  });

  it('快捷方式归属：新建可读回、非本安装文件拒绝覆盖且拒绝删除', (t) => {
    if (process.platform !== 'win32' || shell === null) {
      t.skip('仅 Windows PowerShell 运行');
      return;
    }
    const base = makeTempDir('deploy-tools-shortcut-');
    try {
      const vbs = path.join(base, 'synaptex-tray.vbs');
      const good = path.join(base, 'good.lnk');
      const foreign = path.join(base, 'foreign.lnk');
      writeFileSync(vbs, "' test launcher\nWScript.Quit 0\n", 'utf8');
      const driver = [
        `$ErrorActionPreference = 'Stop'`,
        `. ${psQuote(COMMON)}`,
        `$vbs = ${psQuote(vbs)}`,
        `New-SynaptexShortcut -ShortcutPath ${psQuote(good)} -VbsPath $vbs -WorkingDirectory ${psQuote(base)} -Description 'deploy test'`,
        '$out = [ordered]@{}',
        `$out.owned = Test-SynaptexShortcutOwned -ShortcutPath ${psQuote(good)} -VbsPath $vbs`,
        `$out.details = Get-SynaptexShortcutDetails -ShortcutPath ${psQuote(good)}`,
        `$out.removed = Remove-SynaptexShortcut -ShortcutPath ${psQuote(good)} -VbsPath $vbs`,
        `$out.goodExistsAfter = Test-Path -LiteralPath ${psQuote(good)} -PathType Leaf`,
        '$w = New-Object -ComObject WScript.Shell',
        `$foreign = $w.CreateShortcut(${psQuote(foreign)})`,
        '$foreign.TargetPath = Join-Path $env:SystemRoot "System32\\notepad.exe"',
        '$foreign.Save()',
        `$out.overwriteRejected = $false`,
        `try { New-SynaptexShortcut -ShortcutPath ${psQuote(foreign)} -VbsPath $vbs -WorkingDirectory ${psQuote(base)} -Description 'should fail' } catch { $out.overwriteRejected = $true }`,
        `$out.foreignRemoved = Remove-SynaptexShortcut -ShortcutPath ${psQuote(foreign)} -VbsPath $vbs`,
        `$out.foreignExistsAfter = Test-Path -LiteralPath ${psQuote(foreign)} -PathType Leaf`,
        '$out | ConvertTo-Json -Compress -Depth 4',
      ].join('\n');
      const result = parseJsonOutput<{
        owned: boolean;
        details: { TargetPath: string; Arguments: string; WorkingDirectory: string };
        removed: boolean;
        goodExistsAfter: boolean;
        overwriteRejected: boolean;
        foreignRemoved: boolean;
        foreignExistsAfter: boolean;
      }>(runPsDriver(shell, driver));
      assert.equal(result.owned, true);
      assert.equal(path.basename(result.details.TargetPath).toLowerCase(), 'wscript.exe');
      assert.ok(result.details.Arguments.toLowerCase().includes(vbs.toLowerCase()));
      assert.equal(result.removed, true);
      assert.equal(result.goodExistsAfter, false);
      assert.equal(result.overwriteRejected, true);
      assert.equal(result.foreignRemoved, false);
      assert.equal(result.foreignExistsAfter, true);
    } finally {
      cleanupTempDir(base);
    }
  });

  it('Test-SynaptexPackageRoot 校验当前构建，健康检查真实启停且退出码 0', (t) => {
    if (process.platform !== 'win32' || shell === null) {
      t.skip('仅 Windows PowerShell 运行');
      return;
    }
    const base = makeTempDir('deploy-tools-health-');
    try {
      const healthHome = path.join(base, 'health-home');
      const missingRoot = path.join(base, 'not-a-package');
      const driver = [
        `$ErrorActionPreference = 'Stop'`,
        `. ${psQuote(COMMON)}`,
        '$out = [ordered]@{}',
        `$out.version = Test-SynaptexPackageRoot -PackageRoot ${psQuote(WORKSPACE_ROOT)}`,
        '$out.missingRejected = $false',
        `try { [void](Test-SynaptexPackageRoot -PackageRoot ${psQuote(missingRoot)}) } catch { $out.missingRejected = $true }`,
        `$health = Test-SynaptexRuntimeHealth -PackageRoot ${psQuote(WORKSPACE_ROOT)} -NodeExe ${psQuote(process.execPath)} -DataDir ${psQuote(healthHome)} -TimeoutSec 30`,
        '$out.healthExitCode = $health.ExitCode',
        '$out.healthStatus = "ok"',
        '$out | ConvertTo-Json -Compress',
      ].join('\n');
      const result = parseJsonOutput<{ version: string; missingRejected: boolean; healthExitCode: number; healthStatus: string }>(
        runPsDriver(shell, driver),
      );
      assert.equal(result.version, (JSON.parse(readFileSync(path.join(WORKSPACE_ROOT, 'package.json'), 'utf8')) as { version: string }).version);
      assert.equal(result.missingRejected, true);
      assert.equal(result.healthExitCode, 0);
      assert.equal(result.healthStatus, 'ok');
    } finally {
      cleanupTempDir(base);
    }
  });
});
