import { WORKSPACE_TOOL_TIMEOUT_MS } from '../answer/defaults.js';
/**
 * CodeGraph 代码工具后端（plan §7.3 / §13 / plan.md §3.5）：
 * `codegraph query -j` / `codegraph node` 封装、参数校验/钳位、输出映射/截断与错误归一。
 * 失败以 `ToolOutcome {ok:false,message}` 返回（不抛）；不自行清缓存（由 tools.ts 调用 invalidate）。
 */
import path from 'node:path';
import {
  extractJsonBlock,
  runCommand,
  type CodeGraphCommand,
  type CodeGraphDetector,
  type CommandRunner,
} from './detect.js';
import { defaultCommandRunner } from './detect.js';
import { normalizeWorkspacePath } from './store.js';

/** 内部失败结果：`invalid:true` = 参数校验失败（非 CLI 失败，调用方不得据此清缓存）。 */
export type ToolOutcome =
  | { ok: true; text: string }
  | { ok: false; message: string; invalid?: true };

export class CodeToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodeToolError';
  }
}

export const SEARCH_QUERY_MIN = 1;
export const SEARCH_QUERY_MAX = 500;
export const SEARCH_LIMIT_MIN = 1;
export const SEARCH_LIMIT_MAX = 20;
export const SEARCH_LIMIT_DEFAULT = 8;
export const READ_OFFSET_MIN = 1;
export const READ_OFFSET_MAX = 1_000_000;
export const READ_OFFSET_DEFAULT = 1;
export const READ_LIMIT_MIN = 1;
export const READ_LIMIT_MAX = 200;
export const READ_LIMIT_DEFAULT = 80;
export const READ_OUTPUT_MAX_CHARS = 8_000;
export const READ_TRUNCATION_MARKER = '\n...[truncated]';
export const CODEGRAPH_TOOL_TIMEOUT_MS = WORKSPACE_TOOL_TIMEOUT_MS;

export interface CodegraphSymbolHit {
  name: string;
  kind: string;
  file: string;
  line: number;
  endLine: number;
  qualifiedName?: string;
  signature?: string;
}

export interface CodegraphSearchResult {
  results: CodegraphSymbolHit[];
  truncated: boolean;
}

export interface CodegraphSearchInput {
  query: string;
  limit: number;
}

export interface CodegraphReadInput {
  symbol?: string;
  file?: string;
  offset: number;
  limit: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** 数字参数：缺省取默认；数字取整并钳位到区间；非数字 → 错误。 */
function clampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CodeToolError(`${label} 需为 ${min}..${max} 的整数`);
  }
  const truncated = Math.trunc(value);
  return Math.max(min, Math.min(max, truncated));
}

/** 校验 codegraph_search 参数：query 1..500 必填，limit 1..20 默认 8（越界钳位）。 */
export function validateCodegraphSearchInput(args: unknown): CodegraphSearchInput {
  if (!isPlainObject(args)) throw new CodeToolError('codegraph_search 参数需为对象');
  const rawQuery = args.query;
  if (typeof rawQuery !== 'string') throw new CodeToolError('query 需为字符串');
  const query = rawQuery.trim();
  if (query.length < SEARCH_QUERY_MIN) throw new CodeToolError('query 不能为空');
  if (query.length > SEARCH_QUERY_MAX) throw new CodeToolError(`query 长度不能超过 ${SEARCH_QUERY_MAX} 字符`);
  if (query.startsWith('-')) throw new CodeToolError('query 不能以 - 开头');
  const limit = clampNumber(args.limit, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MIN, SEARCH_LIMIT_MAX, 'limit');
  return { query, limit };
}

function asWorkspacePath(workspace: string): string {
  try {
    return normalizeWorkspacePath(workspace);
  } catch {
    return path.resolve(workspace);
  }
}

/**
 * 校验 workspace 内相对路径：拒绝绝对路径、`..` 逃逸、NUL；`\` 输入内部转 `/`。
 * 返回规范化后的相对路径（`/` 分隔）。
 */
export function resolveWorkspaceRelative(
  workspace: string,
  input: unknown,
): { ok: true; relative: string; absolute: string } | { ok: false; message: string } {
  const raw = isPlainObject(input) && 'file' in input ? input.file : input;
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, message: 'file 需为非空字符串' };
  }
  const text = raw.trim().replace(/\\/g, '/');
  if (text.includes('\0')) return { ok: false, message: 'file 不能包含 NUL 字符' };
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text) || text.startsWith('//')) {
    return { ok: false, message: `file 必须是工作区内相对路径：${raw.trim()}` };
  }
  const workspaceAbs = asWorkspacePath(workspace);
  const absolute = path.resolve(workspaceAbs, text);
  const relativeNative = path.relative(workspaceAbs, absolute);
  if (
    relativeNative === ''
    || path.isAbsolute(relativeNative)
    || relativeNative === '..'
    || relativeNative.startsWith(`..${path.sep}`)
  ) {
    return { ok: false, message: `file 越出工作区范围：${raw.trim()}` };
  }
  return {
    ok: true,
    absolute,
    relative: relativeNative.split(path.sep).join('/'),
  };
}

/** 兼容旧名（返回绝对/相对路径，失败抛 CodeToolError）。 */
export function resolveWorkspaceRelativePath(
  workspace: string,
  rawPath: unknown,
  label = 'file',
): { absolute: string; relative: string } {
  const checked = resolveWorkspaceRelative(workspace, rawPath);
  if (!checked.ok) throw new CodeToolError(checked.message.replace(/^file/, label));
  return { absolute: checked.absolute, relative: checked.relative };
}

/** 校验 codegraph_read 参数：symbol/file 至少一个；offset/limit 仅 file-only 模式可用（数字钳位）。 */
export function validateCodegraphReadInput(args: unknown, workspace: string): CodegraphReadInput {
  if (!isPlainObject(args)) throw new CodeToolError('codegraph_read 参数需为对象');
  let symbol: string | undefined;
  if (args.symbol !== undefined && args.symbol !== null) {
    if (typeof args.symbol !== 'string' || args.symbol.trim() === '') {
      throw new CodeToolError('symbol 需为非空字符串');
    }
    symbol = args.symbol.trim();
    if (symbol.startsWith('-')) throw new CodeToolError('symbol 不能以 - 开头');
  }
  let file: string | undefined;
  if (args.file !== undefined && args.file !== null) {
    if (typeof args.file !== 'string') throw new CodeToolError('file 需为非空字符串');
    const checked = resolveWorkspaceRelative(workspace, args.file);
    if (!checked.ok) throw new CodeToolError(checked.message);
    file = checked.relative;
  }
  if (symbol === undefined && file === undefined) {
    throw new CodeToolError('symbol 与 file 至少提供一个');
  }
  const hasOffset = args.offset !== undefined && args.offset !== null;
  const hasLimit = args.limit !== undefined && args.limit !== null;
  if (symbol !== undefined && (hasOffset || hasLimit)) {
    throw new CodeToolError('offset/limit 只能用于只给 file 的模式');
  }
  const offset = clampNumber(args.offset, READ_OFFSET_DEFAULT, READ_OFFSET_MIN, READ_OFFSET_MAX, 'offset');
  const limit = clampNumber(args.limit, READ_LIMIT_DEFAULT, READ_LIMIT_MIN, READ_LIMIT_MAX, 'limit');
  return {
    ...(symbol === undefined ? {} : { symbol }),
    ...(file === undefined ? {} : { file }),
    offset,
    limit,
  };
}

/** 构造 `codegraph node` 参数（不含命令行前缀 args）。 */
export function buildCodegraphReadArgs(workspace: string, input: CodegraphReadInput): string[] {
  const args = ['node', '-p', workspace];
  if (input.symbol !== undefined) args.push(input.symbol);
  if (input.file !== undefined) args.push('-f', input.file);
  if (input.symbol === undefined) {
    args.push('--offset', String(input.offset), '--limit', String(input.limit));
  }
  return args;
}

/** 构造 `codegraph query` 参数（不含命令行前缀 args）。 */
export function buildCodegraphSearchArgs(workspace: string, input: CodegraphSearchInput): string[] {
  return ['query', '-j', '-p', workspace, '--limit', String(input.limit), input.query];
}

function lineOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
  return undefined;
}

/** `Results truncated at ...` 提示行（与剥离正则同口径；只认整行，字段文本不误报）。 */
const TRUNCATION_NOTICE_LINE = /^\s*Results truncated at/i;

/**
 * 解析 `codegraph query -j` 输出：剔除 `Results truncated at ...` 噪声行（前后/中间均可），
 * 取首个 `[` 到末个 `]`；映射 `node.{name,kind,filePath,startLine,endLine}`；`truncated`
 * 判定 = 出现截断提示行，或解析条数 > limit（裁剪到 limit）。
 */
export function parseCodegraphSearchOutput(stdout: string, limit: number): CodegraphSearchResult {
  const lines = stdout.split(/\r?\n/);
  const notice = lines.some((line) => TRUNCATION_NOTICE_LINE.test(line));
  const cleaned = lines.filter((line) => !TRUNCATION_NOTICE_LINE.test(line)).join('\n');
  let block = extractJsonBlock(cleaned, '[');
  if (block === undefined) {
    const first = cleaned.indexOf('[');
    const last = cleaned.lastIndexOf(']');
    if (first >= 0 && last > first) block = cleaned.slice(first, last + 1);
  }
  if (block === undefined) throw new CodeToolError('codegraph query 输出不是合法 JSON');
  let parsed: unknown;
  try {
    parsed = JSON.parse(block);
  } catch {
    throw new CodeToolError('codegraph query 输出不是合法 JSON');
  }
  if (!Array.isArray(parsed)) throw new CodeToolError('codegraph query 输出需为 JSON 数组');
  const mapped: CodegraphSymbolHit[] = [];
  for (const raw of parsed) {
    const node = isPlainObject(raw) && isPlainObject(raw.node) ? raw.node : raw;
    if (!isPlainObject(node)) continue;
    const name = asNonEmptyString(node.name) ?? asNonEmptyString(node.qualifiedName);
    const fileRaw = asNonEmptyString(node.filePath)
      ?? asNonEmptyString(node.file)
      ?? asNonEmptyString(node.path);
    if (name === undefined || fileRaw === undefined) continue;
    const kind = asNonEmptyString(node.kind) ?? 'unknown';
    const line = lineOf(node.startLine) ?? lineOf(node.line) ?? 0;
    const endLine = lineOf(node.endLine) ?? lineOf(node.end) ?? line;
    const qualifiedName = asNonEmptyString(node.qualifiedName);
    const signature = asNonEmptyString(node.signature);
    mapped.push({
      name,
      kind,
      file: fileRaw.replace(/\\/g, '/'),
      line,
      endLine,
      ...(qualifiedName === undefined ? {} : { qualifiedName }),
      ...(signature === undefined ? {} : { signature }),
    });
  }
  let results = mapped;
  let truncated = notice;
  if (results.length > limit) {
    results = results.slice(0, limit);
    truncated = true;
  }
  return { results, truncated };
}

/** 解析并投影为 codegraph_search 工具文本（`{results,truncated}` JSON）。 */
export function parseSearchOutput(stdout: string, limit: number): ToolOutcome {
  try {
    const parsed = parseCodegraphSearchOutput(stdout, limit);
    return { ok: true, text: JSON.stringify(parsed) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** 截断 codegraph_read 输出：总长 ≤8000，带固定标记 `\n...[truncated]`。 */
export function truncateCodegraphRead(text: string, maxChars = READ_OUTPUT_MAX_CHARS): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const bodyLength = Math.max(0, maxChars - READ_TRUNCATION_MARKER.length);
  return { text: `${text.slice(0, bodyLength)}${READ_TRUNCATION_MARKER}`, truncated: true };
}

export interface CodeGraphBackend {
  search(workspace: string, input: { query: string; limit?: number }): Promise<ToolOutcome>;
  read(workspace: string, input: { symbol?: string; file?: string; offset?: number; limit?: number }): Promise<ToolOutcome>;
}

export interface CodeGraphBackendOptions {
  detector: Pick<CodeGraphDetector, 'locate'>;
  run?: CommandRunner;
  log?: (line: string) => void;
  timeoutMs?: number;
}

function failureMessage(result: { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }, label: string): string {
  if (result.timedOut) return `${label} 超时`;
  const detail = (result.stderr || result.stdout).trim().slice(0, 300);
  return `${label} 失败（exit ${String(result.exitCode)}）${detail === '' ? '' : `：${detail}`}`;
}

export function createCodeGraphBackend(options: CodeGraphBackendOptions): CodeGraphBackend {
  const run = options.run ?? defaultCommandRunner;
  const timeoutMs = options.timeoutMs ?? CODEGRAPH_TOOL_TIMEOUT_MS;
  const command = (): CodeGraphCommand | undefined => options.detector.locate();

  return {
    async search(workspace, input) {
      let validated: CodegraphSearchInput;
      try {
        validated = validateCodegraphSearchInput(input);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error), invalid: true };
      }
      const cli = command();
      if (cli === undefined) return { ok: false, message: 'codegraph CLI not found' };
      const result = await runCommand(
        run,
        cli.command,
        [...cli.args, ...buildCodegraphSearchArgs(workspace, validated)],
        timeoutMs,
      );
      if (result.timedOut || result.exitCode !== 0) {
        return { ok: false, message: failureMessage(result, 'codegraph query') };
      }
      return parseSearchOutput(result.stdout, validated.limit);
    },

    async read(workspace, input) {
      let validated: CodegraphReadInput;
      try {
        validated = validateCodegraphReadInput(input, workspace);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error), invalid: true };
      }
      const cli = command();
      if (cli === undefined) return { ok: false, message: 'codegraph CLI not found' };
      const result = await runCommand(
        run,
        cli.command,
        [...cli.args, ...buildCodegraphReadArgs(workspace, validated)],
        timeoutMs,
      );
      if (result.timedOut || result.exitCode !== 0) {
        return { ok: false, message: failureMessage(result, 'codegraph node') };
      }
      return { ok: true, text: truncateCodegraphRead(result.stdout).text };
    },
  };
}

/** 兼容旧工具执行函数（内部使用；返回 JSON 字符串契约）。 */
export async function runCodegraphSearch(options: {
  workspace: string;
  cli: CodeGraphCommand;
  input: unknown;
  exec?: unknown;
  timeoutMs?: number;
  env?: unknown;
}): Promise<string> {
  const backend = createCodeGraphBackend({
    detector: { locate: () => options.cli },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const outcome = await backend.search(options.workspace, options.input as { query: string });
  if (outcome.ok) return outcome.text;
  throw new CodeToolError(outcome.message);
}

export async function runCodegraphRead(options: {
  workspace: string;
  cli: CodeGraphCommand;
  input: unknown;
  exec?: unknown;
  timeoutMs?: number;
  env?: unknown;
}): Promise<string> {
  const backend = createCodeGraphBackend({
    detector: { locate: () => options.cli },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const outcome = await backend.read(options.workspace, options.input as { file?: string });
  if (outcome.ok) return outcome.text;
  throw new CodeToolError(outcome.message);
}
