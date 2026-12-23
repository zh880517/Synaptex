// 独立的开发回归入口。先在仓库根执行 npm run build；可传已安装的包目录。
import { execSync } from 'node:child_process';
import { copyFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from '../../dist/tests/helpers/tmp.js';

const output = makeTempDir('console-evidence-');
const sandbox = makeTempDir('console-runtime-');
const packageDir = process.argv[2] === '--installed-updates' ? 'http://127.0.0.1:4318' : path.resolve(process.argv[2] ?? WORKSPACE_ROOT);
const executablePath = [
  process.env.SYNAPTEX_TEST_BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(file => file && existsSync(file));

console.log('Browser evidence:', output);
try {
  if (!executablePath) throw new Error('请用 SYNAPTEX_TEST_BROWSER 指定 Chromium 可执行文件。');
  // 限定此进程及子进程的写入位置。引入 Playwright 和服务之前完成重定向。
  const isolated = makeTempDir('isolated-', sandbox);
  Object.assign(process.env, {
    TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox, CODEX_HOME: sandbox, CLAUDE_CONFIG_DIR: sandbox,
    SYNAPTEX_HOME: sandbox, PLAYWRIGHT_BROWSERS_PATH: sandbox,
    npm_config_cache: path.join(sandbox, 'npm-cache'), npm_config_update_notifier: 'false',
  });
  for (const file of ['package.json', 'package-lock.json']) {
    copyFileSync(new URL(file, import.meta.url), path.join(sandbox, file));
  }
  execSync('npm ci --no-audit --no-fund --ignore-scripts --fetch-retries=1', {
    cwd: sandbox, stdio: 'inherit', windowsHide: true,
  });
  const { chromium } = await import(pathToFileURL(path.join(sandbox, 'node_modules/playwright-core/index.mjs')));
  const { exercise } = process.argv[2] === '--installed-updates'
    ? await import('./updates.mjs') : await import('./scenarios.mjs');
  const context = await chromium.launchPersistentContext(makeTempDir('profile-', sandbox), {
    executablePath, headless: true, colorScheme: 'dark', artifactsDir: sandbox, timeout: 30_000,
  });
  // 在 Chromium 用独立 profile 启动后再重定向服务的用户目录，以免破坏系统浏览器启动。
  Object.assign(process.env, { APPDATA: isolated, LOCALAPPDATA: isolated, HOME: isolated, USERPROFILE: isolated });
  try {
    const results = await exercise({ context, output, packageDir, sandbox });
    const report = { node: process.version, browser: context.browser().version(), packageDir, ...results };
    writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log(report);
  } finally {
    await context.close();
  }
} finally {
  cleanupTempDir(sandbox);
}
