// Windows CI：从 tgz 验证真实服务入口和静态资源，所有安装副作用只落本轮测试目录。
import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from '../../dist/tests/helpers/tmp.js';

assert.equal(process.platform, 'win32');
const sandbox = makeTempDir('win-browser-');
try {
  const env = {
    ...process.env, TEMP: sandbox, TMP: sandbox, SYNAPTEX_HOME: path.join(sandbox, 'data'),
    npm_config_cache: path.join(sandbox, 'npm-cache'), npm_config_update_notifier: 'false',
  };
  // 从 PowerShell 7 调起时让 5.1 重建自己的模块路径，避免加载不到 Get-FileHash。
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') delete env[key];
  }
  const options = { cwd: WORKSPACE_ROOT, env, windowsHide: true, stdio: 'inherit' };
  const relative = path.relative(WORKSPACE_ROOT, sandbox);
  assert.match(relative, /^\.tmp\\tests\\win-browser-[A-Za-z0-9]+$/);
  const [pack] = JSON.parse(execSync('npm pack --json --pack-destination ' + relative, {
    ...options, stdio: 'pipe', encoding: 'utf8',
  }));
  const install = path.join(sandbox, 'Synaptex App');
  execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'deploy/install.ps1',
    '-Package', path.join(sandbox, pack.filename), '-InstallDir', install,
    '-StartMenuDir', path.join(sandbox, 'start'), '-StartupDir', path.join(sandbox, 'startup'),
    '-DesktopDir', path.join(sandbox, 'desktop'), '-DesktopShortcut', '-Autostart',
  ], options);
  const pkg = path.join(install, 'node_modules', '@synaptex', 'cli');
  assert.ok(existsSync(path.join(pkg, 'dist/src/server/main.js')));
  execFileSync(process.execPath, ['scripts/installed-smoke.mjs', pkg], options);
  execFileSync(process.execPath, ['scripts/browser/run.mjs', pkg], options);
} finally {
  cleanupTempDir(sandbox);
}
