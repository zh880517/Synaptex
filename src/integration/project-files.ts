import {
  closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync,
  realpathSync, statSync, writeSync, type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { applyEdits, modify, visit } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { validateMarkdownRoot } from '../kb/markdown.js';
import { isStrictlyInside, nodeFileOps, serializeConfig, writeConfigAtomic } from '../settings/config-store.js';

const targets = [
  { id: 'codex', label: 'Codex', path: '.codex/config.toml' },
  { id: 'claude', label: 'Claude Code', path: '.mcp.json' },
  { id: 'agents', label: '.agents', path: '.agents/mcp.json' },
] as const;
type Target = typeof targets[number];
type Transport = 'stdio' | 'streamable-http' | 'node-stdio';
export type ProjectAgent = Target & { connected: boolean; transport?: Transport; error?: string };
export function mcpConnection(url: string, dir: string) {
  const exe = process.platform === 'win32' && process.env.SYNAPTEX_WINDOWS_EXE;
  if (exe) return { url, stdio: { command: exe, args: ['mcp'] } };
  // 直接启动随包发布的入口，不要求全局安装命令，也不依赖 Agent 的 PATH 或启动目录。
  const entry = fileURLToPath(new URL('../server/mcp-stdio.js', import.meta.url));
  const managed = process.platform === 'win32'
    && lstatSync(new URL('../../../SynaptexService.exe', import.meta.url), { throwIfNoEntry: false })?.isFile();
  return { url, stdio: { command: process.execPath, args: [entry, managed ? new URL(url).origin : path.resolve(dir)] } };
}
type Connection = ReturnType<typeof mcpConnection>;
const maxBytes = 1024 * 1024;

// 只向页面返回预先编写的消息，避免解析器异常带出其它 server 的令牌、环境变量等。
class ProjectFileError extends Error {}

function projectFile(root: string, target: Target): string {
  if (validateMarkdownRoot(root) || path.relative(root, realpathSync.native(root)) !== ''
    || !lstatSync(root).isDirectory()) {
    throw new ProjectFileError('请选择普通本机项目目录，不能使用用户根目录或链接。');
  }
  const requested = path.join(root, target.path);
  const dir = path.dirname(requested);
  const real = realpathSync.native(dir);
  if (path.relative(dir, real) && (target.id !== 'codex' || !isStrictlyInside(root, real))) {
    throw new ProjectFileError('配置目录不能通过链接指向工作区外。');
  }
  const file = path.join(real, path.basename(requested));
  const codexHome = process.env.CODEX_HOME?.trim();
  if (codexHome && target.id === 'codex') {
    const home = lstatSync(codexHome, { throwIfNoEntry: false }) ? realpathSync.native(codexHome) : codexHome;
    if (!path.relative(real, home)) throw new ProjectFileError('不能修改 Codex 用户级配置。');
  }
  return file;
}

// 只有这两个项目路径能完整解释链接计数时才允许共享。不能仅凭 nlink 判断归属。
function checkLinks(root: string, file: string, info: BigIntStats): void {
  if (info.isFile() && info.nlink === 1n) return;
  if (info.isFile() && info.nlink === 2n && file === path.join(root, '.mcp.json')) {
    const peer = path.join(root, '.agents', 'claude', 'mcp.json');
    const other = lstatSync(peer, { bigint: true, throwIfNoEntry: false });
    if (other?.isFile() && other.nlink === 2n && other.dev === info.dev && other.ino === info.ino
      && !path.relative(peer, realpathSync.native(peer))) return;
  }
  throw new ProjectFileError('配置存在无法确认归属的链接，请检查项目配置。');
}

function readProjectFile(root: string, file: string): { text?: string; info?: BigIntStats } {
  const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return {};
  checkLinks(root, file, before);
  if (before.size > BigInt(maxBytes)) throw new ProjectFileError('配置超过 1 MiB，请手动检查。');
  const fd = openSync(file, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== before.nlink || info.dev !== before.dev || info.ino !== before.ino
      || info.size !== before.size || path.relative(file, realpathSync.native(file)) !== '') {
      throw new ProjectFileError('配置已变化，请刷新后重试。');
    }
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)), info };
  } finally {
    closeSync(fd);
  }
}

// 原子替换单个路径会拆散硬链接。复核打开的文件和两个名字，再通过同一描述符写回。
function updateShared(root: string, file: string, before: BigIntStats, original: string, next: string) {
  const fd = openSync(file, constants.O_RDWR | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
  try {
    const info = fstatSync(fd, { bigint: true });
    if (info.ino !== before.ino || info.dev !== before.dev || info.nlink !== 2n || info.size !== before.size
      || path.relative(file, realpathSync.native(file))) throw new ProjectFileError('配置已变化，请刷新后重试。');
    checkLinks(root, file, info);
    const bytes = readFileSync(fd);
    if (new TextDecoder('utf-8', { fatal: true }).decode(bytes) !== original) {
      throw new ProjectFileError('配置已变化，请刷新后重试。');
    }
    const write = (data: Buffer) => {
      if (writeSync(fd, data, 0, data.length, 0) !== data.length) throw new Error('写入不完整');
      ftruncateSync(fd, data.length);
      fsyncSync(fd);
    };
    try {
      write(Buffer.from((bytes.length > Buffer.byteLength(original) ? '\uFEFF' : '') + next));
    } catch (error) {
      write(bytes);
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  // 不允许重名键导致检测、编辑、客户端各自采用不同的值。
  const stack: Set<string>[] = [];
  visit(text, {
    onObjectBegin() { stack.push(new Set()); },
    onObjectProperty(name) {
      const keys = stack.at(-1)!;
      if (keys.has(name)) throw new ProjectFileError('JSON 配置含有重复键，请先修复。');
      keys.add(name);
    },
    onObjectEnd() { stack.pop(); },
  });
  return value;
}

/**
 * Windows 独立版由 `Synaptex.exe mcp` 提供 stdio 入口。后台在旧宿主或
 * 开发模式下可能没有 `SYNAPTEX_WINDOWS_EXE`，但项目配置仍是有效的独立版条目。
 * 这里只按固定启动参数识别，不接受 URL、cwd 或额外的启停字段。
 */
function isStandaloneWindowsEntry(entry: Record<string, unknown>): boolean {
  if (process.platform !== 'win32' || entry.url !== undefined || entry.cwd !== undefined
    || (entry.type !== undefined && entry.type !== 'stdio') || entry.enabled === false || entry.disabled === true
    || typeof entry.command !== 'string' || !Array.isArray(entry.args) || entry.args.length !== 1
    || entry.args[0] !== 'mcp') return false;
  return path.win32.basename(entry.command).toLowerCase() === 'synaptex.exe';
}

function connected(text: string | undefined, codex: boolean, { url, stdio }: Connection): Transport | undefined {
  if (text === undefined) return;
  const doc = codex ? parseToml(text) : parseJson(text);
  if (!object(doc)) throw new ProjectFileError('配置的顶层必须是对象。');
  const servers = doc[codex ? 'mcp_servers' : 'mcpServers'];
  if (servers === undefined) return;
  if (!object(servers)) throw new ProjectFileError('MCP 服务列表格式错误，请先修复。');
  if (!Object.hasOwn(servers, 'synaptex')) return;
  const entry = servers.synaptex;
  if (object(entry) && (entry.enabled === undefined || entry.enabled === true) && entry.disabled !== true) {
    if (entry.url === url && entry.command === undefined &&
      (entry.type === 'http' || entry.type === 'streamable-http' || (codex && entry.type === undefined))) {
      return 'streamable-http';
    }
    if (entry.url === undefined && entry.command === stdio.command && entry.cwd === undefined
      && (entry.type === undefined || entry.type === 'stdio')
      && Array.isArray(entry.args) && entry.args.length === stdio.args.length
      && entry.args.every((arg, i) => arg === stdio.args[i])) return 'stdio';
    if (isStandaloneWindowsEntry(entry)) return 'stdio';
    if (stdio.args.length === 1 && stdio.args[0] === 'mcp' && typeof entry.command === 'string'
      && path.win32.basename(entry.command).toLowerCase() === 'node.exe'
      && (entry.type === undefined || entry.type === 'stdio')
      && isDeepStrictEqual(entry.args, [
        path.win32.join(path.win32.dirname(stdio.command), 'dist', 'src', 'server', 'mcp-stdio.js'),
        new URL(url).origin,
      ])) return 'node-stdio';
  }
  throw new ProjectFileError('已有同名 synaptex 配置，启动命令、地址或启用状态不符，请手动核对。');
}

function append(text: string | undefined, codex: boolean, { stdio }: Connection): string {
  if (codex) {
    const eol = text?.includes('\r\n') ? '\r\n' : '\n';
    const prefix = text ? text + (text.endsWith('\n') ? eol : eol + eol) : '';
    return prefix + '[mcp_servers.synaptex]' + eol + 'command = ' + JSON.stringify(stdio.command)
      + eol + 'args = ' + JSON.stringify(stdio.args) + eol;
  }
  const synaptex = { type: 'stdio', ...stdio };
  if (text === undefined) return serializeConfig({ mcpServers: { synaptex } });
  // 只插入新字段，保留其它服务器的精度、空白和转义。
  return applyEdits(text, modify(text, ['mcpServers', 'synaptex'], synaptex, {}));
}

/** 只迁移旧版生成的简单条目。保留其它配置的原始字节，拒绝猜测复杂 TOML 的边界。 */
function migrateConnection(text: string, codex: boolean, { url, stdio }: Connection, legacy: boolean): string {
  const conflict = new ProjectFileError('旧配置含自定义字段或格式，请手动切换到 stdio。');
  if (!codex) {
    const entry = JSON.parse(text).mcpServers.synaptex;
    const keys = legacy ? ['type', 'command', 'args'] : ['type', 'url'];
    if (Object.keys(entry).some(key => !keys.includes(key))) throw conflict;
    return applyEdits(text, modify(text, ['mcpServers', 'synaptex'], { type: 'stdio', ...stdio }, {}));
  }
  const before = parseToml(text);
  const servers = before.mcp_servers;
  if (!object(servers) || !object(servers.synaptex)) throw conflict;
  const old = servers.synaptex;
  const expected = legacy ? { command: old.command, args: old.args } : { url };
  if (!isDeepStrictEqual(structuredClone(old), expected)) throw conflict;
  const line = legacy ? 'command = ' + JSON.stringify(old.command) : 'url = ' + JSON.stringify(url);
  const lines = text.split('\n');
  const index = lines.findIndex((value, i) => value.trim() === line && lines[i - 1]?.trim() === '[mcp_servers.synaptex]');
  if (index < 0) throw conflict;
  if (legacy) {
    if (lines[index + 1]?.trim() !== 'args = ' + JSON.stringify(old.args)) throw conflict;
    lines.splice(index + 1, 1);
  }
  const cr = lines[index]!.endsWith('\r') ? '\r' : '';
  lines[index] = 'command = ' + JSON.stringify(stdio.command) + cr + '\nargs = ' + JSON.stringify(stdio.args) + cr;
  const next = lines.join('\n');
  servers.synaptex = stdio;
  if (!isDeepStrictEqual(structuredClone(parseToml(next)), structuredClone(before))) throw conflict;
  return next;
}

function inspect(root: string, connection: Connection, target: Target, connect: boolean, migrate = false): ProjectAgent {
  try {
    const file = projectFile(root, target);
    const codex = target.id === 'codex';
    const { text: original, info } = readProjectFile(root, file);
    const transport = connected(original, codex, connection);
    if (transport && (!migrate || transport === 'stdio')) return { ...target, connected: true, transport };
    if (migrate && !transport) throw new ProjectFileError('未找到原配置，请刷新状态。');
    const next = migrate ? migrateConnection(original!, codex, connection, transport === 'node-stdio') : append(original, codex, connection);
    if (Buffer.byteLength(next) > maxBytes || connected(next, codex, connection) !== 'stdio') {
      throw new ProjectFileError('无法安全合并配置，请手动检查。');
    }
    if (connect && info?.nlink === 2n && original !== undefined) {
      updateShared(root, file, info, original, next);
    } else if (connect) {
      writeConfigAtomic(file, next, {
        fs: {
          ...nodeFileOps,
          rename(from, to) {
            if (projectFile(root, target) !== file) throw new Error('配置目录已变化');
            const current = readProjectFile(root, file);
            if (current.text !== original || current.info?.nlink !== info?.nlink) throw new Error('配置已变化');
            nodeFileOps.rename(from, to);
          },
        },
      });
    }
    return { ...target, connected: connect, transport: 'stdio' };
  } catch (error) {
    return {
      ...target, connected: false,
      error: error instanceof ProjectFileError ? error.message : '无法处理项目配置，请检查 UTF-8 编码、格式及访问权限。',
    };
  }
}

// Claude Code 的识别目录为 .claude，配置文件却位于工作区根目录。
function hasAgentDirectory(root: string, target: Target): boolean {
  try {
    const dir = lstatSync(path.join(root, '.' + target.id), { throwIfNoEntry: false });
    if (dir?.isDirectory() && !dir.isSymbolicLink()) return true;
    if (target.id !== 'codex' || !dir?.isSymbolicLink()) return false;
    const alias = path.join(root, '.codex');
    return isStrictlyInside(root, realpathSync.native(alias)) && statSync(alias).isDirectory();
  } catch {
    return false;
  }
}

export function projectAgents(root: string, connection: Connection): ProjectAgent[] {
  return targets.filter(target => hasAgentDirectory(root, target))
    .map(target => inspect(root, connection, target, false));
}

export function connectProjectAgent(root: string, connection: Connection, id: string, migrate = false): void {
  const target = targets.find(item => item.id === id);
  if (!target) throw new ProjectFileError('不支持该项目接入方式。');
  if (!hasAgentDirectory(root, target)) {
    throw new ProjectFileError('项目目录 .' + target.id + ' 不存在或是链接，请刷新状态。');
  }
  const result = inspect(root, connection, target, true, migrate);
  if (result.error) throw new ProjectFileError(result.error);
}
