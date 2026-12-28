/**
 * T8 托盘宿主契约（静态 + PowerShell 解析；**不启动托盘**）。
 *
 * 只读文件 + 可选 spawn PowerShell 解析器；不创建 Mutex、不发 HTTP、不写任何文件，
 * 因此 Linux CI 也能跑（托盘本身不在 CI 执行；无 PowerShell 时解析用例 skip）。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

const TRAY_DIR = path.join(WORKSPACE_ROOT, 'tray-host');
const TRAY_PS1 = path.join(TRAY_DIR, 'synaptex-tray.ps1');
const TRAY_VBS = path.join(TRAY_DIR, 'synaptex-tray.vbs');
const INSTALL_PS1 = path.join(TRAY_DIR, 'install.ps1');
const TRAY_README = path.join(TRAY_DIR, 'README.md');
const ROOT_README = path.join(WORKSPACE_ROOT, 'README.md');

const trayPs1 = readFileSync(TRAY_PS1, 'utf8');
const trayVbs = readFileSync(TRAY_VBS, 'utf8');
const installPs1 = readFileSync(INSTALL_PS1, 'utf8');
const trayReadme = readFileSync(TRAY_README, 'utf8');
const rootReadme = readFileSync(ROOT_README, 'utf8');

/** 找可用的 PowerShell：win32 优先 Windows PowerShell 5.1，其它平台用 pwsh（CI 预装）；都没有 → null。 */
function findPowerShell(): { cmd: string; args: string[] } | null {
  const candidates = process.platform === 'win32' ? ['powershell.exe', 'pwsh'] : ['pwsh', 'powershell'];
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (probe.error === undefined && probe.status === 0) {
      return { cmd, args: ['-NoProfile', '-NonInteractive', '-Command'] };
    }
  }
  return null;
}

/** 用 PowerShell 解析器编译脚本，返回 stderr/stdout 里的错误文本（空 = 0 错误）。 */
function parseErrorsWithPowerShell(shell: { cmd: string; args: string[] }, scriptPath: string): string {
  const literal = scriptPath.replace(/'/g, "''");
  const command = [
    '$errors = $null; $tokens = $null;',
    `[void][System.Management.Automation.Language.Parser]::ParseFile('${literal}', [ref]$tokens, [ref]$errors);`,
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 };',
    'exit 0',
  ].join(' ');
  const run = spawnSync(shell.cmd, [...shell.args, command], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.error, undefined, `无法执行 ${shell.cmd}: ${String(run.error)}`);
  return run.status === 0 ? '' : `${run.stdout ?? ''}${run.stderr ?? ''}`;
}

describe('T8 托盘宿主契约（静态 + 解析）', () => {
  it('托盘资源覆盖 100% 到 400% 缩放，图标缺失保留启动回退', () => {
    const ico = readFileSync(path.join(TRAY_DIR, 'synaptex.ico'));
    assert.equal(ico.readUInt32LE(0), 0x10000);
    const sizes = [16, 20, 24, 28, 32, 40, 48, 64];
    assert.equal(ico.readUInt16LE(4), sizes.length);
    sizes.forEach((size, index) => {
      const row = 6 + index * 16;
      assert.equal(ico[row], size);
      assert.equal(ico[row + 1], size);
      assert.equal(ico.readUInt16LE(row + 6), 32);
      const offset = ico.readUInt32LE(row + 12);
      assert.equal(ico.readUInt32LE(offset + 4), size);
      assert.equal(ico.readUInt32LE(offset + 8), 2 * size);
      assert.ok(offset + ico.readUInt32LE(row + 8) <= ico.length);
    });
    assert.match(trayPs1, /SmallIconSize/);
    assert.match(trayPs1, /SystemIcons\]::Application\.Clone/);
    assert.match(trayPs1, /TrayArtwork\.Dispose/);
  });

  it('四件套齐全且非空（>200 B）', () => {
    const files = [TRAY_PS1, TRAY_VBS, INSTALL_PS1, TRAY_README];
    for (const file of files) {
      assert.equal(existsSync(file), true, `缺少 ${path.relative(WORKSPACE_ROOT, file)}`);
      assert.ok(statSync(file).size > 200, `${path.basename(file)} 过小（疑似占位）`);
    }
  });

  it('PowerShell 语法解析 0 错误（两个 .ps1）', (t) => {
    const shell = findPowerShell();
    if (shell === null) {
      t.skip('未找到 PowerShell（CI 无 pwsh 时跳过解析用例）');
      return;
    }
    for (const file of [TRAY_PS1, INSTALL_PS1]) {
      assert.equal(parseErrorsWithPowerShell(shell, file), '', `${path.basename(file)} 解析报错`);
    }
  });

  it('无 PS7-only 语法（PowerShell 5.1 兼容底线）', () => {
    for (const script of [trayPs1, installPs1]) {
      assert.doesNotMatch(script, /\?\?/, '不得使用 ?? 运算符');
      assert.doesNotMatch(script, /\?\./, '不得使用 ?. 空安全访问');
      assert.doesNotMatch(script, /-Parallel\b/, '不得使用 -Parallel');
      assert.doesNotMatch(script, /\$PSStyle\b/, '不得使用 $PSStyle');
    }
  });

  it('单实例契约：只认 Global\\SynaptexTray，不降级 Local\\', () => {
    assert.match(trayPs1, /Global\\SynaptexTray/);
    assert.doesNotMatch(trayPs1, /Local\\SynaptexTray/);
    assert.doesNotMatch(installPs1, /Global\\SynaptexTray/); // 安装器不参与单实例
  });

  it('只启动一个服务入口：node dist/src/server/main.js，无第二套启动', () => {
    assert.match(trayPs1, /dist\/src\/server\/main\.js/);
    assert.match(trayPs1, /Start-Process/);
    assert.doesNotMatch(trayPs1, /Start-Job/);
    assert.doesNotMatch(trayPs1, /Start-Process\s+powershell/i);
    assert.doesNotMatch(trayPs1, /Start-Process[^\n]*npm/i); // 托盘不通过 npm 起服务（注释可提 npm run serve）
  });

  it('无注册表写入（两个 .ps1 与 .vbs）', () => {
    for (const content of [trayPs1, installPs1, trayVbs]) {
      assert.doesNotMatch(content, /HKCU:/);
      assert.doesNotMatch(content, /HKLM:/);
      assert.doesNotMatch(content, /Registry::/);
      assert.doesNotMatch(content, /New-ItemProperty/);
      assert.doesNotMatch(content, /Set-ItemProperty/);
      assert.doesNotMatch(content, /reg\s+add/i);
      assert.doesNotMatch(content, /RegWrite/i);
    }
  });

  it('不按名杀：只杀自己的子进程，强杀前做 CIM 命令行断言', () => {
    assert.doesNotMatch(trayPs1, /Stop-Process\s+-Name/i);
    assert.doesNotMatch(trayPs1, /taskkill/i);
    assert.doesNotMatch(trayPs1, /\/IM\s/);
    assert.match(trayPs1, /\.Kill\(/);
    assert.match(trayPs1, /Stop-Process\s+-Id/);
    assert.match(trayPs1, /Get-CimInstance/);
    assert.match(trayPs1, /CommandLine/);
  });

  it('shutdown 三条件（JSON + X-Synaptex-Request、不带 Origin）并断言 202', () => {
    assert.match(trayPs1, /\/api\/shutdown/);
    assert.match(trayPs1, /X-Synaptex-Request/);
    assert.match(trayPs1, /application\/json/);
    assert.match(trayPs1, /HttpMethod\]::Post|\.Post/);
    assert.match(trayPs1, /202/);
    // 三条件之三：请求**不带** Origin（注释可提「不带 Origin」，但不得有任何 Origin 请求头设置）。
    // 覆盖 Headers.Add / TryAddWithoutValidation / 索引器 / -Headers 四种形态。
    const originHeaderPatterns = [
      /(?:Headers\.Add|-Headers)[^\n]*Origin/i,
      /Headers\.TryAddWithoutValidation[^\n]*Origin/i,
      /Headers\s*\[\s*['"]Origin['"]\s*\]/i,
    ];
    for (const pattern of originHeaderPatterns) {
      assert.doesNotMatch(trayPs1, pattern);
    }
    // 正向自检：守卫不得空转（这些写法都必须被命中）。
    const originSamples = [
      "request.Headers.Add('Origin', 'http://evil')",
      'request.Headers.TryAddWithoutValidation("Origin", value)',
      "request.Headers['Origin'] = 'x'",
      '-Headers @{ Origin = "x" }',
    ];
    for (const sample of originSamples) {
      assert.ok(
        originHeaderPatterns.some((pattern) => pattern.test(sample)),
        `守卫应命中：${sample}`,
      );
    }
  });

  it('日志：三份文件名齐全且不打印密钥/请求头/响应体', () => {
    for (const needle of ['tray.log', 'service.out.log', 'service.err.log', 'logs']) {
      assert.ok(trayPs1.includes(needle), `缺少日志名 ${needle}`);
    }
    for (const secret of ['Authorization', 'apiKey', 'sk-', 'LITLLM_API_KEY', 'ConvertTo-Json $env']) {
      assert.equal(trayPs1.includes(secret), false, `不得出现敏感输出标记 ${secret}`);
    }
  });

  it('dataDir 三优先级与 Node 同源', () => {
    assert.match(trayPs1, /SYNAPTEX_HOME/);
    assert.match(trayPs1, /APPDATA/);
    assert.match(trayPs1, /\.synaptex/);
  });

  it('VBS 契约：隐藏启动、纯 ASCII、无文件/注册表操作', () => {
    for (const needle of [
      'WScript.Shell',
      'sh.Run',
      ', 0, False',
      'synaptex-tray.ps1',
      'powershell.exe',
      '-ExecutionPolicy Bypass',
    ]) {
      assert.ok(trayVbs.includes(needle), `VBS 缺少 ${needle}`);
    }
    assert.doesNotMatch(trayVbs, /DeleteFile/i);
    assert.doesNotMatch(trayVbs, /RegWrite/i);
    // 纯 ASCII（WSH 按 ANSI 解码 .vbs，UTF-8 中文会乱码）
    const bytes = readFileSync(TRAY_VBS);
    assert.equal(bytes.some((byte) => byte > 0x7f), false, 'VBS 必须是纯 ASCII');
    // 引号必须成对（路径引号拼法正确）
    const quotes = (trayVbs.match(/"/g) ?? []).length;
    assert.equal(quotes % 2, 0, 'VBS 引号数量应为偶数');
  });

  it('install.ps1：三条件删除守卫 + -StartupDir + 零注册表', () => {
    assert.match(installPs1, /GetFolderPath\('Startup'\)/);
    assert.match(installPs1, /New-SynaptexShortcut -ShortcutPath/);
    const shared = readFileSync(path.join(WORKSPACE_ROOT, 'deploy', 'deploy-common.ps1'), 'utf8');
    assert.match(shared, /WScript\.Shell/);
    assert.match(shared, /CreateShortcut/);
    assert.match(installPs1, /Test-ShortcutOwned/);
    assert.match(installPs1, /\$StartupDir/);
    assert.match(installPs1, /拒绝删除/);
    assert.match(installPs1, /Remove-Item\s+-LiteralPath/);
    // 注释里可以写「不写 HKCU/HKLM」，但不得有注册表路径/cmdlet 调用。
    assert.doesNotMatch(installPs1, /HKCU:|HKLM:|New-ItemProperty|Set-ItemProperty/);
  });

  it('文档一致性：根 README 给托盘启动入口与「无控制台」，托盘 README 给自启/日志/安全边界', () => {
    assert.match(rootReadme, /tray-host\/synaptex-tray\.vbs/);
    assert.match(rootReadme, /无控制台/);
    assert.match(rootReadme, /tray\.log/);
    assert.match(rootReadme, /install\.ps1/);
    for (const needle of ['tray.log', '-Enable', '-Disable', '安全边界', '已知限制']) {
      assert.ok(trayReadme.includes(needle), `tray-host/README.md 缺少 ${needle}`);
    }
  });

  it('五项菜单与页面入口齐备', () => {
    for (const label of ['打开管理页', '打开会话页', '复制服务地址', '重启服务', '退出']) {
      assert.ok(trayPs1.includes(label), `菜单缺少「${label}」`);
    }
    assert.match(trayPs1, /\/settings/);
    assert.match(trayPs1, /\/settings#sessions/);
  });

  it('全局异常处理、预检失败可见性与探测 URL 分离（静态）', () => {
    // F5：UI/AppDomain 全局异常 → 记日志（只记类型）+ 气泡 + 安全退出。
    assert.match(trayPs1, /Application\]::add_ThreadException/);
    assert.match(trayPs1, /CurrentDomain\.add_UnhandledException/);
    assert.match(trayPs1, /error-class/);
    // F2：预检失败给具体 hint；缺 node/entry 直接退出（不留后台图标）。
    assert.match(trayPs1, /LastStartFailureHint/);
    for (const kind of ['no-node', 'no-entry', 'port-busy']) {
      assert.ok(trayPs1.includes(`'${kind}'`), `缺少预检失败类型 ${kind}`);
    }
    assert.match(trayPs1, /Start-Sleep -Milliseconds 2000/);
    // F3：Starting 用「探测 URL」，锁 url 只在就绪/attach 后权威。
    assert.match(trayPs1, /function Resolve-ProbeUrl/);
    assert.match(trayPs1, /Test-ServiceHealth -Url \$script:ProbeUrl/);
    // F1：每次重启前重置 shutdown 状态（保证第二轮也走优雅停）。
    assert.match(trayPs1, /function Reset-ShutdownRequest/);
    assert.match(trayPs1, /Reset-ShutdownRequest/);
  });

  it('附着服务的健康检查不阻塞托盘菜单消息循环', () => {
    assert.match(trayPs1, /function Start-ServiceHealthProbe/);
    assert.match(trayPs1, /function Complete-ServiceHealthProbe/);
    assert.match(trayPs1, /AttachedHealthProbe/);
    assert.match(trayPs1, /if \(\$null -eq \$script:Notify\)/);
    assert.match(trayPs1, /if \(\$null -eq \$healthy\) \{ break \}/);
  });

  it('R-60：F2 不可恢复失败必须「先 Stop-TrayUi 再 return 1」，且 Stop-TrayUi 定义/调用成对', () => {
    // 缺口（t9-plan §2.5）：上面只断言了 hint 类型与气泡，**没锁清理顺序**——
    // 顺序写反（先 return 1 再清理）会留下后台图标/未释放的 UI 资源，而静态断言看不出来。
    const noNodeAt = trayPs1.indexOf("LastStartFailureKind -eq 'no-node'");
    assert.ok(noNodeAt > 0, '找不到 no-node 不可恢复分支');
    const branch = trayPs1.slice(noNodeAt, noNodeAt + 600);
    assert.match(branch, /LastStartFailureKind -eq 'no-entry'/, '该分支必须同时覆盖 no-entry');
    assert.match(
      branch,
      /Start-Sleep -Milliseconds 2000\s*\r?\n\s*Stop-TrayUi\s*\r?\n\s*return 1/,
      '顺序必须是 2s 让气泡可见 → Stop-TrayUi → return 1（不得留后台图标）',
    );
    // 定义唯一 + 调用点仍在（Exit-Tray、错误兜底、F2 分支三处）。
    assert.equal((trayPs1.match(/function Stop-TrayUi\b/g) ?? []).length, 1, 'Stop-TrayUi 只能定义一次');
    const callCount = (trayPs1.match(/(?<!function )Stop-TrayUi/g) ?? []).length;
    assert.ok(callCount >= 3, `Stop-TrayUi 调用点应 ≥3（Exit-Tray / 兜底 / F2），实际 ${callCount}`);
    // 定义必须在首个调用点之前（PowerShell 此处按脚本顺序解析，先定义后使用）。
    assert.ok(trayPs1.indexOf('function Stop-TrayUi') < trayPs1.indexOf('Stop-TrayUi', trayPs1.indexOf('function Stop-TrayUi') + 10));
  });
});
