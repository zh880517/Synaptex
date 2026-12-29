import { WORKSPACE_STATUS_TIMEOUT_MS, WORKSPACE_SYNC_TIMEOUT_MS } from '../answer/defaults.js';
/**
 * CodeGraph 检测与内存可用性缓存（plan §6 / §13 / plan.md §3.4）。
 *
 * - CLI 定位：`SYNAPTEX_CODEGRAPH_PATH` 非空优先（`.js` → process.execPath + [file]）；
 *   Windows 不走 cmd.exe：解析 npm 全局包平台包（node.exe + lib/dist/bin/codegraph.js），
 *   缺平台包回退 `node <npm-shim.js>`；非 Windows 直接执行 PATH 中的 `codegraph`；
 * - 检测：`codegraph status --json <workspace>`（5s）；`initialized !== true` 不可用；
 * - 新鲜度：pendingChanges 任一 >0、index.reindexRecommended === true、index.state 存在且 !== 'complete'
 *   → `codegraph sync <workspace>`（20s），成功才可用；
 * - 缓存：仅内存；只缓存可用；不可用每次重测；并发（含 ensureFresh）按 workspace 单飞；
 * - 永不调用 `init`；构造期零 IO（不读环境/文件系统）。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { normalizeWorkspacePath, workspacePathKey } from './store.js';

/** 可直接执行的命令行前缀（后续 CLI 参数追加在 args 之后）。 */
export interface CodeGraphCommand {
  command: string;
  args: readonly string[];
}
export type CliCommand = CodeGraphCommand;

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: { timeoutMs: number; cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

/** 旧内部执行器形状（保留给 codegraph/grep 内部兼容）。 */
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}
export type ExecFn = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number; env?: Readonly<Record<string, string | undefined>> },
) => Promise<ExecResult>;

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

/** 缺省执行器（CommandRunner）：spawn shell:false；超时真正 kill 子进程；不抛异常。 */
export const defaultCommandRunner: CommandRunner = (command, args, options) => new Promise<CommandResult>((resolve) => {
  let stdout = '';
  let stderr = '';
  let settled = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  const finish = (exitCode: number | null): void => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    resolve({ stdout, stderr, exitCode, timedOut });
  };
  try {
    child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    resolve({ stdout: '', stderr: error instanceof Error ? error.message : String(error), exitCode: null, timedOut: false });
    return;
  }
  if (Number.isFinite(options.timeoutMs)) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill();
      } catch {
        // 进程可能已退出。
      }
      finish(null);
    }, Math.max(1, options.timeoutMs));
    timer.unref?.();
  }
  child.stdout?.on('data', (chunk: Buffer) => {
    if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.toString('utf8');
  });
  child.on('error', (error) => {
    stderr = stderr === '' ? error.message : `${stderr}\n${error.message}`;
    finish(null);
  });
  child.on('close', (code) => {
    finish(typeof code === 'number' ? code : null);
  });
});

/** 兼容旧命名：默认 CommandRunner。 */
export const defaultExec: ExecFn = (command, args, options) => new Promise<ExecResult>((resolve) => {
  void defaultCommandRunner(command, args, {
    timeoutMs: options.timeoutMs,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  }).then((result) => {
    resolve({
      code: result.exitCode ?? -1,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.timedOut ? { timedOut: true } : {}),
    });
  });
});

/** 从混合文本中提取第一个平衡的 JSON 对象/数组块（忽略字符串内的括号）。 */
export function extractJsonBlock(text: string, open: '{' | '['): string | undefined {
  const close = open === '{' ? '}' : ']';
  const start = text.indexOf(open);
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

export interface LocateCliOptions {
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  /** 平台包名后缀（win32-<arch>）；缺省 process.arch。 */
  arch?: string;
  nodeExecutable?: string;
  exists?: (file: string) => boolean;
  readText?: (file: string) => string | undefined;
  readdir?: (dir: string) => string[];
}

function envValue(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  if (typeof env[name] === 'string') return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && typeof env[key] === 'string') return env[key];
  }
  return undefined;
}

function isJsFile(file: string): boolean {
  return /\.(?:cjs|mjs|js)$/i.test(file);
}

function defaultReadText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function joinImpl(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === 'win32' ? path.win32 : path.posix;
}

function resolvePackageEntry(
  packageRoot: string,
  rootNodeModules: string,
  platform: NodeJS.Platform,
  arch: string,
  exists: (f: string) => boolean,
): CodeGraphCommand | undefined {
  const impl = joinImpl(platform);
  const nodeExeDefault = process.execPath;
  if (platform === 'win32') {
    const scope = '@colbymchenry';
    const platformName = `codegraph-win32-${arch}`;
    const pkgName = 'codegraph';
    const nested = impl.join(packageRoot, 'node_modules', scope, platformName);
    const hoisted = impl.join(rootNodeModules, scope, platformName);
    const platformDirs = [
      nested,
      hoisted,
      impl.join(rootNodeModules, platformName),
    ];
    for (const dir of platformDirs) {
      const entry = impl.join(dir, 'lib', 'dist', 'bin', 'codegraph.js');
      if (!exists(entry)) continue;
      const nodeExe = impl.join(dir, 'node.exe');
      if (exists(nodeExe)) return { command: nodeExe, args: [entry] };
    }
    // 兼容旧布局：包根的 lib/dist/bin/codegraph.js。
    const rootEntry = impl.join(packageRoot, 'lib', 'dist', 'bin', 'codegraph.js');
    if (exists(rootEntry)) {
      const localNode = impl.join(packageRoot, 'node.exe');
      return { command: exists(localNode) ? localNode : nodeExeDefault, args: [rootEntry] };
    }
    const shim = impl.join(packageRoot, 'npm-shim.js');
    if (exists(shim)) return { command: nodeExeDefault, args: [shim] };
    // 包名兜底（非 scoped / 其它 scope 的 codegraph 包由调用方目录扫描覆盖）。
    void pkgName;
    return undefined;
  }
  const rootEntry = impl.join(packageRoot, 'lib', 'dist', 'bin', 'codegraph.js');
  if (exists(rootEntry)) return { command: process.execPath, args: [rootEntry] };
  const shim = impl.join(packageRoot, 'npm-shim.js');
  if (exists(shim)) return { command: process.execPath, args: [shim] };
  return undefined;
}

/** 扫描一个根目录下的 node_modules 包（支持 scoped / 非 scoped codegraph 包与平台包）。 */
function resolveUnderRoot(
  root: string,
  platform: NodeJS.Platform,
  arch: string,
  exists: (f: string) => boolean,
  readText: (f: string) => string | undefined,
  readdir: (dir: string) => string[],
  seenPackageRoots: Set<string>,
): CodeGraphCommand | undefined {
  const impl = joinImpl(platform);
  const nodeModules = impl.join(root, 'node_modules');
  const candidates: string[] = [
    impl.join(nodeModules, '@colbymchenry', 'codegraph'),
    impl.join(nodeModules, 'codegraph'),
  ];
  const rootNodeModules = nodeModules;
  // 目录扫描兜底（fake fs 或其它 scope 包名）。
  try {
    for (const entry of readdir(nodeModules)) {
      if (entry.startsWith('@')) {
        try {
          for (const child of readdir(impl.join(nodeModules, entry))) {
            if (/codegraph/i.test(child)) candidates.push(impl.join(nodeModules, entry, child));
          }
        } catch {
          // 忽略不可读 scope 目录。
        }
      } else if (/codegraph/i.test(entry)) {
        candidates.push(impl.join(nodeModules, entry));
      }
    }
  } catch {
    // node_modules 不存在/不可读：忽略。
  }
  for (const packageRoot of candidates) {
    if (seenPackageRoots.has(packageRoot)) continue;
    seenPackageRoots.add(packageRoot);
    const entry = resolvePackageEntry(packageRoot, rootNodeModules, platform, arch, exists);
    if (entry !== undefined) return entry;
    // 包根自身可能是平台包（例如 node_modules/@colbymchenry/codegraph-win32-x64）。
    const platformEntry = impl.join(packageRoot, 'lib', 'dist', 'bin', 'codegraph.js');
    if (exists(platformEntry)) {
      const nodeExe = impl.join(packageRoot, 'node.exe');
      if (platform === 'win32' && exists(nodeExe)) return { command: nodeExe, args: [platformEntry] };
      return { command: process.execPath, args: [platformEntry] };
    }
    // shim 文本解析兜底（真实 npm .cmd 文本引用 node_modules 下的 JS 入口）。
    void readText;
  }
  return undefined;
}

/**
 * 定位 CodeGraph CLI（只读探测；找不到返回 undefined）。
 * 构造期不调用；每次 locate/detect 时按当前 env/文件系统探测。
 */
export function locateCodeGraphCli(options: LocateCliOptions = {}): CodeGraphCommand | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const nodeExe = options.nodeExecutable ?? process.execPath;
  const exists = options.exists ?? existsSync;
  const readText = options.readText ?? defaultReadText;
  const readdir = options.readdir ?? ((dir: string) => readdirSync(dir));
  const impl = joinImpl(platform);

  // 1) 环境变量覆盖：非空优先（`.js` → node + [file]；否则直接执行）。
  const override = envValue(env, 'SYNAPTEX_CODEGRAPH_PATH')?.trim();
  if (override !== undefined && override !== '') {
    if (isJsFile(override)) return { command: nodeExe, args: [override] };
    return { command: override, args: [] };
  }

  const pathValue = envValue(env, 'PATH') ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathDirs = pathValue
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter((entry) => entry !== '');

  if (platform !== 'win32') {
    for (const dir of pathDirs) {
      const candidate = impl.join(dir, 'codegraph');
      if (exists(candidate)) return { command: candidate, args: [] };
    }
    return undefined;
  }

  // 2) Windows：候选根 = PATH 中各目录 + APPDATA\npm + npm_config_prefix。
  const roots: string[] = [];
  for (const dir of pathDirs) {
    roots.push(dir);
  }
  const appData = envValue(env, 'APPDATA');
  if (appData !== undefined && appData.trim() !== '') {
    roots.push(impl.join(appData.trim(), 'npm'));
  }
  const npmPrefix = envValue(env, 'npm_config_prefix');
  if (npmPrefix !== undefined && npmPrefix.trim() !== '') roots.push(npmPrefix.trim());
  const seen = new Set<string>();
  for (const root of roots) {
    if (seen.has(root)) continue;
    seen.add(root);
    const found = resolveUnderRoot(root, platform, arch, exists, readText, readdir, new Set<string>());
    if (found !== undefined) return found;
    // shim 文本兜底：从 codegraph.cmd 提取 node_modules 下的 JS 入口。
    for (const shimName of ['codegraph.cmd', 'codegraph.bat', 'codegraph.ps1']) {
      const shimPath = impl.join(root, shimName);
      if (!exists(shimPath)) continue;
      const text = readText(shimPath);
      if (text === undefined) continue;
      const match = /node_modules[\\/]([^"%\r\n\s]+?\.(?:c?js|mjs))/i.exec(text.replace(/\\/g, '/'));
      if (match?.[0] !== undefined) {
        const candidate = impl.resolve(root, match[0].replace(/\//g, impl.sep));
        if (exists(candidate)) return { command: nodeExe, args: [candidate] };
      }
    }
  }
  // 3) 直接可执行 `.exe/.com`（不经 cmd.exe）。
  for (const dir of pathDirs) {
    for (const ext of ['.exe', '.com']) {
      const candidate = impl.join(dir, `codegraph${ext}`);
      if (exists(candidate)) return { command: candidate, args: [] };
    }
  }
  return undefined;
}

export interface CodeGraphStatusJson {
  initialized?: unknown;
  projectPath?: unknown;
  version?: unknown;
  pendingChanges?: { added?: unknown; modified?: unknown; removed?: unknown } | null;
  index?: { reindexRecommended?: unknown; state?: unknown } | null;
  [key: string]: unknown;
}

/** status 会向上查找最近的索引。不能用父级的索引回答子工作区的问题。 */
export function isProjectIndex(status: CodeGraphStatusJson, root: string, platform = process.platform): boolean {
  if (status.projectPath === undefined) return true; // 兼容未返回 projectPath 的旧版。
  return typeof status.projectPath === 'string' && joinImpl(platform).isAbsolute(status.projectPath)
    && workspacePathKey(status.projectPath, platform) === workspacePathKey(root, platform);
}

/** 解析 `codegraph status --json` 输出（容忍前后噪声文本；取首个 `{` 到末个 `}` 兜底）。 */
export function parseCodeGraphStatus(stdout: string): CodeGraphStatusJson | undefined {
  const candidates: string[] = [];
  let cursor = stdout.indexOf('{');
  while (cursor >= 0) {
    const block = extractJsonBlock(stdout.slice(cursor), '{');
    if (block !== undefined) candidates.push(block);
    cursor = stdout.indexOf('{', cursor + 1);
  }
  const first = stdout.indexOf('{');
  const last = stdout.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(stdout.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as CodeGraphStatusJson;
      }
    } catch {
      // 尝试下一个候选。
    }
  }
  return undefined;
}

function positiveNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** 过期判定（冻结 §6.3）：pendingChanges 任一 >0 / reindexRecommended / index.state 存在（含空串）且 !== complete。 */
export function isCodeGraphIndexStale(status: CodeGraphStatusJson): boolean {
  const pending = status.pendingChanges;
  if (pending && typeof pending === 'object') {
    if (positiveNumber(pending.added) || positiveNumber(pending.modified) || positiveNumber(pending.removed)) {
      return true;
    }
  }
  const index = status.index;
  if (index && typeof index === 'object') {
    if (index.reindexRecommended === true) return true;
    if (typeof index.state === 'string' && index.state !== 'complete') return true;
  }
  return false;
}

export interface CodeGraphAvailability {
  available: boolean;
  cliVersion?: string;
  indexState?: string;
  checkedAt: number;
  lastError?: string;
}

export interface CodeGraphDetectorOptions {
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  arch?: string;
  /** 注入执行器（plan.md CommandRunner 形状：{stdout,stderr,exitCode,timedOut}）。 */
  run?: CommandRunner;
  /** 兼容旧内部执行器形状（{code,stdout,stderr}）；run 优先。 */
  exec?: ExecFn;
  exists?: (file: string) => boolean;
  readText?: (file: string) => string | undefined;
  readdir?: (dir: string) => string[];
  nodeExecutable?: string;
  now?: () => number;
  statusTimeoutMs?: number;
  syncTimeoutMs?: number;
  log?: (line: string) => void;
  /** 测试注入：完全替换 CLI 定位。 */
  locate?: () => CodeGraphCommand | undefined;
}

export interface CodeGraphDetector {
  locate(): CodeGraphCommand | undefined;
  getCached(workspace: string): CodeGraphAvailability | undefined;
  detect(workspace: string): Promise<CodeGraphAvailability>;
  /** 请求期只读取 status，不因索引过期主动执行 sync。 */
  checkStatus(workspace: string, budgetMs?: number): Promise<CodeGraphAvailability>;
  /** `budgetMs` 可选：本次请求剩余预算；status/sync 不得超出，预算耗尽直接判不可用。 */
  ensureFresh(workspace: string, budgetMs?: number): Promise<CodeGraphAvailability>;
  invalidate(workspace: string, reason?: string): void;
}

/** 旧内部检测器最小面兼容别名。 */
export type CodeGraphDetectLike = CodeGraphDetector & {
  checkForRequest(workspace: string): Promise<CodeGraphAvailability>;
  peek(workspace: string): CodeGraphAvailability | undefined;
  cli(): CodeGraphCommand | undefined;
};

export const DEFAULT_STATUS_TIMEOUT_MS = WORKSPACE_STATUS_TIMEOUT_MS;
export const DEFAULT_SYNC_TIMEOUT_MS = WORKSPACE_SYNC_TIMEOUT_MS;

function normalizeRawResult(raw: unknown): CommandResult {
  if (raw === null || typeof raw !== 'object') {
    return { stdout: '', stderr: '', exitCode: null, timedOut: false };
  }
  const value = raw as Record<string, unknown>;
  const exit = value.exitCode !== undefined ? value.exitCode : value.code;
  return {
    stdout: typeof value.stdout === 'string' ? value.stdout : '',
    stderr: typeof value.stderr === 'string' ? value.stderr : '',
    exitCode: typeof exit === 'number' ? exit : null,
    timedOut: value.timedOut === true,
  };
}

async function runWithTimeout(
  runner: (command: string, args: readonly string[], options: { timeoutMs: number }) => Promise<unknown>,
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<CommandResult> {
  if (!Number.isFinite(timeoutMs)) {
    try {
      return normalizeRawResult(await runner(command, args, { timeoutMs }));
    } catch (error) {
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: null,
        timedOut: false,
      };
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let raceTimedOut = false;
  const timeout = new Promise<CommandResult>((resolve) => {
    timer = setTimeout(() => {
      raceTimedOut = true;
      resolve({ stdout: '', stderr: `timeout after ${timeoutMs}ms`, exitCode: null, timedOut: true });
    }, Math.max(1, timeoutMs));
  });
  try {
    const raw = await Promise.race([
      Promise.resolve()
        .then(() => runner(command, args, { timeoutMs }))
        .catch((error: unknown): CommandResult => ({
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
          exitCode: null,
          timedOut: false,
        })),
      timeout,
    ]);
    const result = normalizeRawResult(raw);
    if (raceTimedOut) return { ...result, timedOut: true };
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 以 CommandRunner 执行命令并施加本地超时保护（导出供 codegraph/grep 后端复用）。 */
export function runCommand(
  runner: CommandRunner,
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<CommandResult> {
  return runWithTimeout(runner, command, args, timeoutMs);
}

export class CodeGraphDetectorImpl implements CodeGraphDetectLike {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string | undefined;
  private readonly runner: CommandRunner;
  private readonly exists: (file: string) => boolean;
  private readonly readText: (file: string) => string | undefined;
  private readonly readdir: (dir: string) => string[];
  private readonly nodeExecutable: string | undefined;
  private readonly now: () => number;
  private readonly statusTimeoutMs: number;
  private readonly syncTimeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly locateFn: () => CodeGraphCommand | undefined;
  private located: CodeGraphCommand | undefined;
  private readonly cache = new Map<string, CodeGraphAvailability>();
  private readonly inFlight = new Map<string, Promise<CodeGraphAvailability>>();

  constructor(options: CodeGraphDetectorOptions = {}) {
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch;
    this.exists = options.exists ?? existsSync;
    this.readText = options.readText ?? defaultReadText;
    this.readdir = options.readdir ?? ((dir: string) => readdirSync(dir));
    this.nodeExecutable = options.nodeExecutable;
    this.now = options.now ?? (() => Date.now());
    // 大型工作区的 CLI 状态检查可能超过默认 5 秒，仍受本次问答剩余时间限制。
    const configured = Number(envValue(this.env, 'SYNAPTEX_CODEGRAPH_STATUS_TIMEOUT_MS'));
    this.statusTimeoutMs = options.statusTimeoutMs
      ?? (Number.isInteger(configured) && configured > 0 && configured <= 30_000 ? configured : DEFAULT_STATUS_TIMEOUT_MS);
    this.syncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
    this.log = options.log ?? (() => undefined);
    const injectedLocate = options.locate;
    const injectedRun = options.run;
    const injectedExec = options.exec;
    this.runner = injectedRun
      ?? (injectedExec === undefined
        ? defaultCommandRunner
        : async (command, args, opts) => normalizeRawResult(await injectedExec(command, args, { timeoutMs: opts.timeoutMs })));
    this.locateFn = () => {
      if (injectedLocate !== undefined) return injectedLocate();
      return locateCodeGraphCli({
        env: this.env,
        platform: this.platform,
        ...(this.arch === undefined ? {} : { arch: this.arch }),
        ...(this.nodeExecutable === undefined ? {} : { nodeExecutable: this.nodeExecutable }),
        exists: this.exists,
        readText: this.readText,
        readdir: this.readdir,
      });
    };
  }

  /** 定位 CLI（每次调用前若尚未成功定位则探测；找不到不缓存）。 */
  locate(): CodeGraphCommand | undefined {
    if (this.located !== undefined) return this.located;
    const found = this.locateFn();
    if (found !== undefined) this.located = found;
    return found;
  }

  /** 兼容旧别名。 */
  cli(): CodeGraphCommand | undefined {
    return this.locate();
  }

  private keyOf(workspace: string): string {
    try {
      return workspacePathKey(workspace, this.platform);
    } catch {
      return workspace;
    }
  }

  private normalizedOf(workspace: string): string {
    return normalizeWorkspacePath(workspace, this.platform);
  }

  getCached(workspace: string): CodeGraphAvailability | undefined {
    const cached = this.cache.get(this.keyOf(workspace));
    return cached === undefined ? undefined : { ...cached };
  }

  /** 兼容旧别名。 */
  peek(workspace: string): CodeGraphAvailability | undefined {
    return this.getCached(workspace);
  }

  invalidate(workspace: string, reason?: string): void {
    const key = this.keyOf(workspace);
    const had = this.cache.delete(key);
    if (had || (reason !== undefined && reason !== '')) {
      this.log(
        `[codegraph] cleared available marker for ${workspace}${reason === undefined ? '' : `: ${reason}`}`,
      );
    }
  }

  /** 首次检测/重检（不可用不缓存；并发合并）。 */
  detect(workspace: string): Promise<CodeGraphAvailability> {
    return this.check(workspace, undefined, true);
  }

  /** 请求期只读取 status。索引有待同步时继续使用现有索引，不执行 sync。 */
  checkStatus(workspace: string, budgetMs?: number): Promise<CodeGraphAvailability> {
    return this.check(workspace, budgetMs, false);
  }

  /** 请求期新鲜度检查：缓存可用也执行一次 status（必要时 sync）；未缓存走检测。并发单飞。 */
  ensureFresh(workspace: string, budgetMs?: number): Promise<CodeGraphAvailability> {
    return this.check(workspace, budgetMs, true);
  }

  /** 兼容旧名。 */
  checkForRequest(workspace: string): Promise<CodeGraphAvailability> {
    return this.check(workspace, undefined, true);
  }

  private check(workspace: string, budgetMs: number | undefined, syncStale: boolean): Promise<CodeGraphAvailability> {
    let normalized: string;
    try {
      normalized = this.normalizedOf(workspace);
    } catch (error) {
      return Promise.resolve({
        available: false,
        checkedAt: this.now(),
        lastError: error instanceof Error ? error.message : String(error),
      });
    }
    const key = workspacePathKey(normalized, this.platform);
    const flightKey = `${key}\0${syncStale ? 'sync' : 'status'}`;
    const existing = this.inFlight.get(flightKey);
    if (existing !== undefined) return existing;
    let promise!: Promise<CodeGraphAvailability>;
    promise = this.runCheck(normalized, key, budgetMs, syncStale).finally(() => {
      if (this.inFlight.get(flightKey) === promise) this.inFlight.delete(flightKey);
    });
    this.inFlight.set(flightKey, promise);
    return promise;
  }

  private async runCheck(
    normalized: string,
    key: string,
    budgetMs: number | undefined,
    syncStale: boolean,
  ): Promise<CodeGraphAvailability> {
    const startedAt = Date.now();
    const budgetLeft = (): number | undefined => (
      budgetMs === undefined ? undefined : Math.max(0, Math.floor(budgetMs - (Date.now() - startedAt)))
    );
    const checkedAt = this.now();
    const fail = (message: string): CodeGraphAvailability => {
      this.cache.delete(key);
      this.log(`[codegraph] ${normalized} unavailable: ${message}`);
      return { available: false, checkedAt, lastError: message };
    };
    const command = this.locate();
    if (command === undefined) return fail('codegraph CLI not found');
    const statusBudget = budgetLeft();
    if (statusBudget !== undefined && statusBudget <= 0) return fail('budget exhausted before status');
    const statusTimeoutMs = statusBudget === undefined
      ? this.statusTimeoutMs
      : Math.max(1, Math.min(this.statusTimeoutMs, statusBudget));
    const status = await runWithTimeout(
      this.runner,
      command.command,
      [...command.args, 'status', '--json', normalized],
      statusTimeoutMs,
    );
    if (status.timedOut) return fail('status timeout');
    if (status.exitCode !== 0) {
      const detail = (status.stderr || status.stdout).trim().slice(0, 200);
      return fail(`status failed (exit ${String(status.exitCode)})${detail === '' ? '' : `: ${detail}`}`);
    }
    const parsed = parseCodeGraphStatus(status.stdout);
    if (parsed === undefined) return fail('status output is not valid JSON');
    if (parsed.initialized !== true) return fail('index not initialized');
    if (!isProjectIndex(parsed, normalized, this.platform)) return fail('index belongs to another workspace');
    if (syncStale && isCodeGraphIndexStale(parsed)) {
      const syncBudget = budgetLeft();
      if (syncBudget !== undefined && syncBudget <= 0) return fail('budget exhausted before sync');
      const syncTimeoutMs = syncBudget === undefined
        ? this.syncTimeoutMs
        : Math.max(1, Math.min(this.syncTimeoutMs, syncBudget));
      const sync = await runWithTimeout(
        this.runner,
        command.command,
        [...command.args, 'sync', normalized],
        syncTimeoutMs,
      );
      if (sync.timedOut) return fail('sync timeout');
      if (sync.exitCode !== 0) {
        const detail = (sync.stderr || sync.stdout).trim().slice(0, 200);
        return fail(`sync failed (exit ${String(sync.exitCode)})${detail === '' ? '' : `: ${detail}`}`);
      }
    }
    const cliVersion = typeof parsed.version === 'string' ? parsed.version : undefined;
    const indexState = typeof parsed.index?.state === 'string' ? parsed.index.state : undefined;
    const result: CodeGraphAvailability = {
      available: true,
      checkedAt,
      ...(cliVersion === undefined ? {} : { cliVersion }),
      ...(indexState === undefined ? {} : { indexState }),
    };
    this.cache.set(key, result);
    return result;
  }
}

export function createCodeGraphDetector(options: CodeGraphDetectorOptions = {}): CodeGraphDetectorImpl {
  return new CodeGraphDetectorImpl(options);
}
