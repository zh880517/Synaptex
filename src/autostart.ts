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
  return execFileSync('schtasks.exe', [...args], { encoding: 'utf8', windowsHide: true });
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

export function enableAutostart(
  env: NodeJS.ProcessEnv = process.env,
  run: TaskSchedulerRunner = defaultRunner,
): AutostartStatus {
  assertWindows();
  const command = commandPath(env);
  run(['/Create', '/TN', AUTOSTART_TASK_NAME, '/SC', 'ONLOGON', '/TR', taskRunValue(command), '/RL', 'LIMITED', '/F']);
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
      lastRunResult: field(raw, ['Last Run Result']),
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

