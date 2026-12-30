// Windows CI：从当前构建验证真实服务入口和静态资源，所有测试副作用只落本轮目录。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  execFileSync(process.execPath, ['scripts/browser/run.mjs', WORKSPACE_ROOT], options);
} finally {
  cleanupTempDir(sandbox);
}
