import { execFileSync } from 'node:child_process';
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
  return execFileSync('schtasks.exe', [...args], { encoding: 'utf8', windowsHide: true });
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
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) return path.join(localAppData, 'Synaptex', 'npm');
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
  const expected = normalizeTaskCommand(taskRunValue(status.command));
  const actual = normalizeTaskCommand(field(status.raw, ['Task To Run', '任务要运行的程序']));
  const state = field(status.raw, ['Scheduled Task State', '计划任务状态'])?.toLowerCase();
  const schedule = field(status.raw, ['Schedule Type', '计划类型'])?.toLowerCase();
  const runAs = field(status.raw, ['Run As User', '运行用户']);
  const enabled = state === undefined || /enabled|启用/.test(state);
  const onLogon = schedule === undefined || /at logon|logon|登录/.test(schedule);
  return actual === expected && enabled && onLogon && currentUserMatches(runAs, env);
}

export function enableAutostart(
  env: NodeJS.ProcessEnv = process.env,
  run: TaskSchedulerRunner = defaultRunner,
): AutostartStatus {
  assertWindows();
  const command = commandPath(env);
  try {
    run(['/Create', '/TN', AUTOSTART_TASK_NAME, '/SC', 'ONLOGON', '/TR', taskRunValue(command), '/RL', 'LIMITED', '/F']);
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

