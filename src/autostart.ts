import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const AUTOSTART_TASK_NAME = 'Synaptex';

export interface AutostartStatus {
  exists: boolean;
  taskName: string;
  command: string;
  status?: string;
  lastRunResult?: string;
  raw?: string;
}

export interface TaskSchedulerRunner {
  (args: readonly string[]): string;
}

function defaultRunner(args: readonly string[]): string {
  if (args[0] === '/Query') return queryWithPowerShell();
  if (args[0] === '/Create') return createHiddenTask(args);
  return execFileSync('schtasks.exe', [...args], { encoding: 'utf8', windowsHide: true });
}

function powerShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function createHiddenTask(args: readonly string[]): string {
  const trIndex = args.indexOf('/TR');
  const runValue = trIndex >= 0 ? args[trIndex + 1] : undefined;
  const match = typeof runValue === 'string' ? runValue.match(/^"(.+)"\s+serve$/) : undefined;
  if (!match?.[1]) throw new Error('autostart 缺少 synaptex serve 命令路径');
  const launcherIndex = args.indexOf('/LAUNCHER');
  const launcher = launcherIndex >= 0 ? args[launcherIndex + 1] : launcherPath();
  if (typeof launcher !== 'string' || launcher.trim() === '') throw new Error('autostart 缺少隐藏启动脚本路径');
  const argument = `//B //NoLogo "${launcher}"`;
  const script = [
    `$taskName = ${powerShellLiteral(AUTOSTART_TASK_NAME)}`,
    "$exe = Join-Path $env:SystemRoot 'System32\\wscript.exe'",
    `$argument = ${powerShellLiteral(argument)}`,
    `$user = "$env:USERDOMAIN\\$env:USERNAME"`,
    '$action = New-ScheduledTaskAction -Execute $exe -Argument $argument',
    '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user',
    '$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited',
    '$settings = New-ScheduledTaskSettingsSet -Hidden -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)',
    'Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null',
  ].join('; ');
  return execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
  ], { encoding: 'utf8', windowsHide: true });
}

function dataHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SYNAPTEX_HOME?.trim();
  if (configured) return path.resolve(configured);
  if (process.platform === 'win32' && env.APPDATA?.trim()) return path.join(env.APPDATA, 'Synaptex');
  return path.join(env.HOME?.trim() || '.', '.synaptex');
}

export function launcherPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(dataHome(env), 'autostart-launcher.vbs');
}

export function launcherScript(command: string, nodePath = process.execPath, synaptexHome?: string): string {
  const cliPath = path.win32.join(path.win32.dirname(command), 'node_modules', '@synaptex', 'cli', 'dist', 'src', 'cli.js');
  const run = `"${nodePath}" "${cliPath}" serve`.replaceAll('"', '""');
  const home = synaptexHome?.trim();
  if (home !== undefined && /[\r\n]/.test(home)) {
    throw new Error('SYNAPTEX_HOME 不能包含换行');
  }
  const environmentLine = home === undefined
    ? undefined
    : `shell.Environment("Process")("SYNAPTEX_HOME") = "${home.replaceAll('"', '""')}"`;
  return [
    'Option Explicit',
    'Dim shell',
    'Set shell = CreateObject("WScript.Shell")',
    ...(environmentLine === undefined ? [] : [environmentLine]),
    `shell.Run "${run}", 0, False`,
    '',
  ].join('\r\n');
}

function writeLauncher(env: NodeJS.ProcessEnv, command: string): void {
  const target = launcherPath(env);
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, launcherScript(command, process.execPath, dataHome(env)), { encoding: 'utf8' });
  renameSync(temporary, target);
}

function queryWithPowerShell(): string {
  const script = [
    "$task = Get-ScheduledTask -TaskName 'Synaptex' -ErrorAction Stop",
    "$info = Get-ScheduledTaskInfo -TaskName 'Synaptex' -ErrorAction Stop",
    "$action = @($task.Actions)[0]",
    "$trigger = @($task.Triggers) | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' } | Select-Object -First 1",
    "'Status: ' + $task.State",
    "'Task To Run: ' + $action.Execute + $(if ($action.Arguments) { ' ' + $action.Arguments } else { '' })",
    "'Scheduled Task State: ' + $(if ($task.Settings.Enabled) { 'Enabled' } else { 'Disabled' })",
    "'Run As User: ' + $task.Principal.UserId",
    "'Schedule Type: ' + $(if ($trigger) { 'At logon time' } else { 'Unknown' })",
    "'Hidden: ' + [string]$task.Settings.Hidden",
    "'Last Run Result: ' + $info.LastTaskResult",
  ].join('; ');
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8', windowsHide: true,
    });
  } catch {
    throw new Error('ERROR: The system cannot find the file specified.');
  }
}

function assertWindows(): void {
  if (process.platform !== 'win32') {
    throw new Error('autostart 仅支持 Windows 当前用户登录任务');
  }
}

export function npmPrefix(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SYNAPTEX_NPM_PREFIX?.trim();
  if (configured) return path.resolve(configured);
  if (process.platform === 'win32') {
    // Follow npm's standard Windows global prefix. Packages installed with
    // `npm install --global` expose their shims from `%APPDATA%\npm`, which is
    // normally already on PATH for MCP hosts and other user-facing tools.
    const appData = env.APPDATA?.trim();
    if (appData) return path.join(appData, 'npm');
    const userProfile = env.USERPROFILE?.trim() || env.HOME?.trim();
    if (userProfile) return path.join(userProfile, 'AppData', 'Roaming', 'npm');
  }
  return path.join(env.HOME?.trim() || '.', '.local', 'share', 'synaptex', 'npm');
}

export function commandPath(env: NodeJS.ProcessEnv = process.env): string {
  const command = process.platform === 'win32' ? 'synaptex.cmd' : 'synaptex';
  return path.join(npmPrefix(env), command);
}

function taskRunValue(command: string): string {
  // schtasks stores the complete command line in /TR. Quote the path so a user
  // profile containing spaces remains valid, while keeping `serve` separate.
  return `\"${command}\" serve`;
}

function normalizeTaskCommand(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.trim().replace(/^\"([^\"]+)\"\s*/, '$1 ').replace(/^\"|\"$/g, '').replace(/\s+/g, ' ').toLowerCase();
}

function currentUserMatches(value: string | undefined, env: NodeJS.ProcessEnv): boolean {
  const user = env.USERNAME?.trim().toLowerCase();
  if (!user || !value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === user || normalized.endsWith(`\\${user}`) || normalized.endsWith(`/${user}`);
}

function matchesExpectedTask(status: AutostartStatus, env: NodeJS.ProcessEnv): boolean {
  if (!status.raw) return false;
  const actual = normalizeTaskCommand(field(status.raw, ['Task To Run', '任务要运行的程序']));
  const state = field(status.raw, ['Scheduled Task State', '计划任务状态'])?.toLowerCase();
  const schedule = field(status.raw, ['Schedule Type', '计划类型'])?.toLowerCase();
  const runAs = field(status.raw, ['Run As User', '运行用户']);
  const hidden = field(status.raw, ['Hidden', '隐藏'])?.toLowerCase();
  const enabled = state === undefined || /enabled|启用/.test(state);
  const onLogon = schedule === undefined || /at logon|logon|登录/.test(schedule);
  const hiddenTask = hidden === undefined || /true|yes|是/.test(hidden);
  const launcher = normalizeTaskCommand(launcherPath(env)) ?? '';
  const actionIsHiddenLauncher = actual?.includes('wscript.exe') === true
    && actual.includes('//b')
    && actual.includes(launcher);
  return actionIsHiddenLauncher && enabled && onLogon && hiddenTask && currentUserMatches(runAs, env);
}

export function enableAutostart(
  env: NodeJS.ProcessEnv = process.env,
  run: TaskSchedulerRunner = defaultRunner,
): AutostartStatus {
  assertWindows();
  const command = commandPath(env);
  const createArgs = ['/Create', '/TN', AUTOSTART_TASK_NAME, '/SC', 'ONLOGON', '/TR', taskRunValue(command), '/RL', 'LIMITED', '/F'];
  if (run === defaultRunner) {
    writeLauncher(env, command);
    createArgs.push('/LAUNCHER', launcherPath(env));
  }
  try {
    run(createArgs);
  } catch (error) {
    // Some Windows policies deny schtasks /Create even though the current user
    // can query and run an existing task. Treat that case as idempotent only
    // when the existing task exactly matches the current user serve action.
    try {
      const existing = statusAutostart(env, run);
      if (existing.exists && matchesExpectedTask(existing, env)) return existing;
    } catch {
      // Preserve the original creation error below.
    }
    throw error;
  }
  return statusAutostart(env, run);
}

export function disableAutostart(
  env: NodeJS.ProcessEnv = process.env,
  run: TaskSchedulerRunner = defaultRunner,
): AutostartStatus {
  assertWindows();
  try {
    run(['/Delete', '/TN', AUTOSTART_TASK_NAME, '/F']);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // schtasks uses exit code 1 when the task does not exist. Treat that state
    // as an idempotent disable, but preserve other failures for the caller.
    if (!/cannot find|不存在|找不到|error:\s*1\b/i.test(message)) throw error;
  }
  return statusAutostart(env, run);
}

function field(raw: string, names: readonly string[]): string | undefined {
  for (const name of names) {
    const match = raw.match(new RegExp(`^${name}\\s*:\\s*(.+)$`, 'im')); 
    if (match?.[1] !== undefined) return match[1].trim();
  }
  return undefined;
}

export function statusAutostart(
  env: NodeJS.ProcessEnv = process.env,
  run: TaskSchedulerRunner = defaultRunner,
): AutostartStatus {
  assertWindows();
  const command = commandPath(env);
  try {
    const raw = run(['/Query', '/TN', AUTOSTART_TASK_NAME, '/FO', 'LIST', '/V']);
    return {
      exists: true,
      taskName: AUTOSTART_TASK_NAME,
      command,
      status: field(raw, ['Status']),
      lastRunResult: field(raw, ['Last Run Result', 'Last Result', '上次运行结果']),
      raw,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/cannot find|不存在|找不到|error:\s*1\b/i.test(message)) {
      return { exists: false, taskName: AUTOSTART_TASK_NAME, command };
    }
    throw error;
  }
}

