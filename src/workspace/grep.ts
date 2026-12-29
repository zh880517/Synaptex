import { WORKSPACE_TOOL_TIMEOUT_MS } from '../answer/defaults.js';
/**
 * `code_grep` 后端（plan §7.3 / §13 / plan.md §3.5）：
 * 字面量、大小写敏感；后端顺序固定 `rg` →（workspace 有 `.git`）`git grep` → 内置 Node 文本扫描。
 * 某后端成功（含 0 匹配）即返回；后端不可用/出错/超时才落到下一个；全失败 → `{ok:false}`。
 * 内置扫描跳过 `.git`/`node_modules`/`.codegraph`/`dist`/`build`（任意深度）、符号链接、
 * 二进制（前 8KB 含 NUL）与大于 1MiB 的文件。
 */
import { existsSync } from 'node:fs';
import { lstat, opendir, readFile } from 'node:fs/promises';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import path from 'node:path';
import {
  defaultCommandRunner,
  runCommand,
  type CommandResult,
  type CommandRunner,
} from './detect.js';
import type { ToolOutcome } from './codegraph.js';
import { normalizeWorkspacePath } from './store.js';

export const GREP_LIMIT_MIN = 1;
export const GREP_LIMIT_MAX = 200;
export const GREP_LIMIT_DEFAULT = 30;
export const GREP_CONTEXT_MIN = 0;
export const GREP_CONTEXT_MAX = 10;
export const GREP_CONTEXT_DEFAULT = 2;
export const GREP_SKIP_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules', '.codegraph', 'dist', 'build']);
export const GREP_MAX_FILE_BYTES = 1024 * 1024;
export const GREP_TOOL_TIMEOUT_MS = WORKSPACE_TOOL_TIMEOUT_MS;

export interface GrepContextLine {
  line: number;
  text: string;
}

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
  context: GrepContextLine[];
}

export interface CodeGrepResult {
  matches: GrepMatch[];
  truncated: boolean;
}

export interface CodeGrepInput {
  pattern: string;
  path?: string;
  limit: number;
  contextLines: number;
}

export type { ToolOutcome };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} 需为 ${min}..${max} 的整数`);
  }
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function workspaceAbsOf(workspace: string, platform?: NodeJS.Platform): string {
  try {
    return normalizeWorkspacePath(workspace, platform);
  } catch {
    return path.resolve(workspace);
  }
}

function resolveGrepTarget(
  workspace: string,
  rawPath: unknown,
  platform?: NodeJS.Platform,
): { absolute: string; relative?: string } {
  const workspaceAbs = workspaceAbsOf(workspace, platform);
  if (rawPath === undefined || rawPath === null) return { absolute: workspaceAbs };
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new Error('path 需为非空字符串');
  }
  const input = rawPath.trim();
  if (input.includes('\0')) throw new Error('path 不能包含 NUL 字符');
  const normalizedInput = input.replace(/\\/g, '/');
  if (normalizedInput.startsWith('/') || /^[A-Za-z]:/.test(normalizedInput) || normalizedInput.startsWith('//')) {
    throw new Error(`path 必须是工作区内相对路径：${input}`);
  }
  const absolute = path.resolve(workspaceAbs, normalizedInput);
  const relativeNative = path.relative(workspaceAbs, absolute);
  if (
    path.isAbsolute(relativeNative)
    || relativeNative === '..'
    || relativeNative.startsWith(`..${path.sep}`)
  ) {
    throw new Error(`path 越出工作区范围：${input}`);
  }
  if (relativeNative === '') return { absolute: workspaceAbs };
  return { absolute, relative: relativeNative.split(path.sep).join('/') };
}

/** 校验 code_grep 参数：pattern 必填字面量、大小写敏感；数字参数缺省/取整/钳位。 */
export function validateCodeGrepInput(args: unknown, workspace: string, platform?: NodeJS.Platform): CodeGrepInput {
  if (!isPlainObject(args)) throw new Error('code_grep 参数需为对象');
  if (typeof args.pattern !== 'string' || args.pattern === '') {
    throw new Error('pattern 需为非空字符串（字面量、大小写敏感）');
  }
  const target = resolveGrepTarget(workspace, args.path, platform);
  const limit = clampNumber(args.limit, GREP_LIMIT_DEFAULT, GREP_LIMIT_MIN, GREP_LIMIT_MAX, 'limit');
  const contextLines = clampNumber(
    args.contextLines,
    GREP_CONTEXT_DEFAULT,
    GREP_CONTEXT_MIN,
    GREP_CONTEXT_MAX,
    'contextLines',
  );
  return {
    pattern: args.pattern,
    ...(target.relative === undefined ? {} : { path: target.relative }),
    limit,
    contextLines,
  };
}

/** 在 PATH 中定位可执行文件（Windows 只看 .exe/.com 与裸文件，不碰 .cmd/.ps1）。 */
export function locateExecutable(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync,
): string | undefined {
  const impl = platform === 'win32' ? path.win32 : path.posix;
  let pathValue: string | undefined;
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path' && typeof env[key] === 'string') {
      pathValue = env[key];
      break;
    }
  }
  if (!pathValue) return undefined;
  const delimiter = platform === 'win32' ? ';' : ':';
  for (const raw of pathValue.split(delimiter)) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (dir === '') continue;
    if (platform === 'win32') {
      for (const ext of ['.exe', '.com']) {
        const candidate = impl.join(dir, `${name}${ext}`);
        if (exists(candidate)) return candidate;
      }
      const bare = impl.join(dir, name);
      if (exists(bare)) return bare;
    } else {
      const candidate = impl.join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}

function normalizeFile(file: string, workspace?: string): string {
  let normalized = file.replace(/\\/g, '/');
  if (workspace !== undefined) {
    const workspaceSlash = workspace.replace(/\\/g, '/');
    if (path.isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file)) {
      const relative = path.relative(workspaceAbsOf(workspace), file).replace(/\\/g, '/');
      if (!relative.startsWith('../')) normalized = relative;
    } else if (workspaceSlash !== '' && normalized.startsWith(`${workspaceSlash}/`)) {
      normalized = normalized.slice(workspaceSlash.length + 1);
    }
  }
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  return normalized;
}

interface RawEntry {
  file: string;
  line: number;
  text: string;
  isMatch: boolean;
}

function buildMatches(entries: readonly RawEntry[], limit: number, contextLines: number): CodeGrepResult {
  const byFile = new Map<string, RawEntry[]>();
  for (const entry of entries) {
    const list = byFile.get(entry.file);
    if (list) list.push(entry);
    else byFile.set(entry.file, [entry]);
  }
  const matches: GrepMatch[] = [];
  // rg 并行读取时到达顺序不稳定。先固定文件顺序再截断，避免同一查询两次取到不同代码。
  for (const file of [...byFile.keys()].sort()) {
    const list = byFile.get(file)!;
    const sorted = [...list].sort((a, b) => a.line - b.line);
    for (const entry of sorted) {
      if (!entry.isMatch) continue;
      const context: GrepContextLine[] = [];
      for (const other of sorted) {
        if (other.line === entry.line) continue;
        if (other.line < entry.line - contextLines || other.line > entry.line + contextLines) continue;
        context.push({ line: other.line, text: other.text });
      }
      context.sort((a, b) => a.line - b.line);
      matches.push({ file, line: entry.line, text: entry.text, context });
    }
  }
  if (matches.length > limit) {
    return { matches: matches.slice(0, limit), truncated: true };
  }
  return { matches, truncated: false };
}

/** 解析 `rg --json` 输出。 */
export function parseRgJsonOutput(
  stdout: string,
  limit: number,
  contextLines: number,
  workspace?: string,
): CodeGrepResult {
  const entries: RawEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || !trimmed.startsWith('{')) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainObject(event)) continue;
    const type = event.type;
    if (type !== 'match' && type !== 'context') continue;
    const data = event.data;
    if (!isPlainObject(data)) continue;
    const pathText = isPlainObject(data.path) ? data.path.text : undefined;
    const lines = isPlainObject(data.lines) ? data.lines.text : undefined;
    const lineNumber = data.line_number;
    if (typeof pathText !== 'string' || typeof lines !== 'string' || typeof lineNumber !== 'number') continue;
    entries.push({
      file: normalizeFile(pathText, workspace),
      line: Math.floor(lineNumber),
      text: lines.replace(/\r?\n$/, ''),
      isMatch: type === 'match',
    });
  }
  return buildMatches(entries, limit, contextLines);
}

/** 解析 `git grep -n -C <n>` 输出（match 用 `:`，context 用 `-`，组间 `--`）。 */
export function parseGitGrepOutput(
  stdout: string,
  limit: number,
  contextLines: number,
  workspace?: string,
): CodeGrepResult {
  const entries: RawEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line === '--' || line === '') continue;
    const match = /^(.*?)([:-])(\d+)\2(.*)$/.exec(line);
    if (match === null) continue;
    const file = normalizeFile(match[1] ?? '', workspace);
    const separator = match[2];
    const lineNo = Number.parseInt(match[3] ?? '', 10);
    if (file === '' || !Number.isInteger(lineNo)) continue;
    entries.push({
      file,
      line: lineNo,
      text: match[4] ?? '',
      isMatch: separator === ':',
    });
  }
  return buildMatches(entries, limit, contextLines);
}

function isBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

/** 内置 Node 扫描（跳过排除目录/符号链接/二进制/>1MiB；路径不存在时抛错）。 */
export async function scanWorkspaceText(options: {
  deadline?: number;
  workspace: string;
  pattern: string;
  targetAbsolute: string;
  limit: number;
  contextLines: number;
  platform?: NodeJS.Platform;
}): Promise<CodeGrepResult> {
  const workspaceAbs = workspaceAbsOf(options.workspace, options.platform);
  const deadline = options.deadline ?? (Number.isFinite(GREP_TOOL_TIMEOUT_MS)
    ? Date.now() + GREP_TOOL_TIMEOUT_MS : Number.POSITIVE_INFINITY);
  const signal = Number.isFinite(deadline) ? AbortSignal.timeout(Math.max(1, deadline - Date.now())) : undefined;
  function checkBudget() {
    if (signal?.aborted || (Number.isFinite(deadline) && Date.now() >= deadline)) throw new Error('code_grep 超时');
  }

  async function* files(absolute: string): AsyncGenerator<string> {
    checkBudget();
    const info = await lstat(absolute).catch(() => undefined);
    if (!info) {
      if (absolute === options.targetAbsolute) throw new Error('搜索路径不存在或不可读');
      return;
    }
    if (info.isSymbolicLink()) return;
    if (info.isFile() && info.size <= GREP_MAX_FILE_BYTES) yield absolute;
    if (!info.isDirectory()) return;
    const dir = await opendir(absolute, { bufferSize: 32 }).catch(() => undefined);
    if (!dir) return;
    for await (const entry of dir) {
      checkBudget();
      if (entry.isSymbolicLink() || GREP_SKIP_DIRS.has(entry.name)) continue;
      yield* files(path.join(absolute, entry.name));
    }
  }

  const matches: GrepMatch[] = [];
  for await (const absolute of files(options.targetAbsolute)) {
    checkBudget();
    const buffer = await (signal === undefined ? readFile(absolute) : readFile(absolute, { signal })).catch(() => undefined);
    checkBudget();
    if (!buffer || isBinary(buffer)) continue;
    const relative = path.relative(workspaceAbs, absolute).split(path.sep).join('/');
    const lines = buffer.toString('utf8').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (index % 4096 === 0) {
        await yieldTurn();
        checkBudget();
      }
      const text = lines[index]!;
      if (!text.includes(options.pattern)) continue;
      const context: GrepContextLine[] = [];
      for (let offset = Math.max(0, index - options.contextLines); offset < index; offset += 1) {
        context.push({ line: offset + 1, text: lines[offset]! });
      }
      for (
        let offset = index + 1;
        offset <= Math.min(lines.length - 1, index + options.contextLines);
        offset += 1
      ) {
        context.push({ line: offset + 1, text: lines[offset]! });
      }
      matches.push({ file: relative, line: index + 1, text, context });
      if (matches.length > options.limit) {
        return { matches: matches.slice(0, options.limit), truncated: true };
      }
    }
  }
  return { matches, truncated: false };
}

function hasGitRepo(workspace: string, exists: (p: string) => boolean): boolean {
  return exists(path.join(workspace, '.git'));
}

export interface GrepBackendOptions {
  run?: CommandRunner;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
  log?: (line: string) => void;
  timeoutMs?: number;
}

export interface GrepBackend {
  grep(
    workspace: string,
    input: { pattern: string; path?: string; limit?: number; contextLines?: number },
    deadlineMs?: number,
  ): Promise<ToolOutcome>;
}

export function createGrepBackend(options: GrepBackendOptions = {}): GrepBackend {
  const run = options.run ?? defaultCommandRunner;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const timeoutMs = options.timeoutMs ?? GREP_TOOL_TIMEOUT_MS;
  const log = options.log ?? (() => undefined);

  return {
    async grep(workspace, input, deadlineMs) {
      let validated: CodeGrepInput;
      let target: { absolute: string; relative?: string };
      try {
        validated = validateCodeGrepInput(input, workspace, platform);
        target = resolveGrepTarget(workspace, validated.path, platform);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      const workspaceAbs = workspaceAbsOf(workspace, platform);
      let lastError = 'grep 后端全部失败';
      // 统一 deadline（CR-9）：所有后端共享同一预算；超时/预算耗尽立即停止后端链，不再 fallthrough。
      const startedAt = Date.now();
      const deadline = Number.isFinite(timeoutMs)
        ? Math.min(startedAt + Math.max(1, timeoutMs), deadlineMs ?? Infinity)
        : (deadlineMs ?? Infinity);
      const remaining = (): number => deadline - Date.now();
      const timeoutFailure = (label?: string): ToolOutcome => ({
        ok: false,
        message: label === undefined ? 'code_grep 超时' : `code_grep 超时（${label}）`,
      });

      // 1) rg
      const rgPath = locateExecutable('rg', env, platform, exists);
      if (rgPath !== undefined) {
        const rgBudget = remaining();
        if (rgBudget <= 0) return timeoutFailure();
        const args = [
          '--json',
          '-F',
          '-s',
          '--context',
          String(validated.contextLines),
          '--',
          validated.pattern,
          target.absolute,
        ];
        const result = await runCommand(run, rgPath, args, Math.max(1, rgBudget));
        if (result.timedOut) return timeoutFailure('rg');
        if (!result.timedOut && result.exitCode === 1) {
          return { ok: true, text: JSON.stringify({ matches: [], truncated: false }) };
        }
        if (!result.timedOut && result.exitCode === 0) {
          log(`code_grep rg hits (limit=${validated.limit})`);
          const parsed = parseRgJsonOutput(result.stdout, validated.limit, validated.contextLines, workspaceAbs);
          return { ok: true, text: JSON.stringify(parsed) };
        }
        lastError = result.timedOut
          ? 'rg 超时'
          : `rg 失败（exit ${String(result.exitCode)}）：${result.stderr.trim().slice(0, 200)}`;
      }

      // 2) git grep（workspace 是 git 仓库时）
      if (hasGitRepo(workspaceAbs, exists)) {
        const gitBudget = remaining();
        if (gitBudget <= 0) return timeoutFailure();
        const pathArg = validated.path ?? '.';
        const result = await runCommand(
          run,
          'git',
          [
            '-C',
            workspaceAbs,
            'grep',
            '--no-color',
            '-n',
            '-F',
            '-I',
            '-C',
            String(validated.contextLines),
            '-e',
            validated.pattern,
            '--',
            pathArg,
          ],
          Math.max(1, gitBudget),
        );
        if (result.timedOut) return timeoutFailure('git grep');
        if (!result.timedOut && result.exitCode === 1) {
          return { ok: true, text: JSON.stringify({ matches: [], truncated: false }) };
        }
        if (!result.timedOut && result.exitCode === 0) {
          log(`code_grep git grep hits (limit=${validated.limit})`);
          const parsed = parseGitGrepOutput(result.stdout, validated.limit, validated.contextLines, workspaceAbs);
          return { ok: true, text: JSON.stringify(parsed) };
        }
        lastError = result.timedOut
          ? 'git grep 超时'
          : `git grep 失败（exit ${String(result.exitCode)}）：${result.stderr.trim().slice(0, 200)}`;
      }

      // 3) 内置 Node 扫描
      if (remaining() <= 0) return timeoutFailure();
      try {
        log(`code_grep builtin scan (limit=${validated.limit})`);
        const parsed = await scanWorkspaceText({
          deadline,
          workspace: workspaceAbs,
          pattern: validated.pattern,
          targetAbsolute: target.absolute,
          limit: validated.limit,
          contextLines: validated.contextLines,
          platform,
        });
        return { ok: true, text: JSON.stringify(parsed) };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        return { ok: false, message: lastError };
      }
    },
  };
}

/** 兼容旧入口：返回 JSON 字符串（失败抛 Error）。 */
export async function codeGrep(options: {
  workspace: string;
  input: unknown;
  exec?: unknown;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  locateRg?: unknown;
  isGitRepo?: unknown;
}): Promise<string> {
  const backend = createGrepBackend({
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const outcome = await backend.grep(options.workspace, options.input as { pattern: string });
  if (outcome.ok) return outcome.text;
  throw new Error(outcome.message);
}
