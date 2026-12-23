import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync,
} from 'node:fs';
import path from 'node:path';
import { applyEdits, modify, visit } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { validateMarkdownRoot } from '../kb/markdown.js';
import { nodeFileOps, serializeConfig, writeConfigAtomic } from '../settings/config-store.js';

const targets = [
  { id: 'codex', label: 'Codex', path: '.codex/config.toml' },
  { id: 'claude', label: 'Claude Code', path: '.mcp.json' },
  { id: 'agents', label: '.agents', path: '.agents/mcp.json' },
] as const;
type Target = typeof targets[number];
export type ProjectAgent = Target & { connected: boolean; error?: string };
const maxBytes = 1024 * 1024;

// 只向页面返回预先编写的消息，避免解析器异常带出其它 server 的令牌、环境变量等。
class ProjectFileError extends Error {}

function readProjectFile(root: string, file: string): string | undefined {
  if (validateMarkdownRoot(root) || path.relative(root, realpathSync.native(root)) !== ''
    || !lstatSync(root).isDirectory()) {
    throw new ProjectFileError('请选择普通本机项目目录，不能使用用户根目录或链接。');
  }
  const dir = path.dirname(file);
  const codexHome = process.env.CODEX_HOME?.trim();
  if (codexHome && path.relative(file, path.join(codexHome, 'config.toml')) === '') {
    throw new ProjectFileError('不能修改 Codex 用户级配置。');
  }
  const parent = lstatSync(dir, { throwIfNoEntry: false });
  if (!parent) return;
  if (!parent.isDirectory() || parent.isSymbolicLink() || path.relative(dir, realpathSync.native(dir)) !== '') {
    throw new ProjectFileError('配置目录必须是普通目录，不能经过链接。');
  }
  const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return;
  if (!before.isFile() || before.nlink !== 1n) throw new ProjectFileError('配置必须是无链接的普通文件。');
  if (before.size > BigInt(maxBytes)) throw new ProjectFileError('配置超过 1 MiB，请手动检查。');
  const fd = openSync(file, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.dev !== before.dev || info.ino !== before.ino
      || info.size !== before.size || path.relative(file, realpathSync.native(file)) !== '') {
      throw new ProjectFileError('配置已变化，请刷新后重试。');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd));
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

function connected(text: string | undefined, codex: boolean, url: string): boolean {
  if (text === undefined) return false;
  const doc = codex ? parseToml(text) : parseJson(text);
  if (!object(doc)) throw new ProjectFileError('配置的顶层必须是对象。');
  const servers = doc[codex ? 'mcp_servers' : 'mcpServers'];
  if (servers === undefined) return false;
  if (!object(servers)) throw new ProjectFileError('MCP 服务列表格式错误，请先修复。');
  if (!Object.hasOwn(servers, 'synaptex')) return false;
  const entry = servers.synaptex;
  if (!object(entry) || entry.url !== url || entry.command !== undefined
    || (entry.enabled !== undefined && entry.enabled !== true) || entry.disabled === true
    || (!codex && entry.type !== 'http' && entry.type !== 'streamable-http')) {
    throw new ProjectFileError('已有同名 synaptex 配置，地址、传输方式或启用状态不符，请手动核对。');
  }
  return true;
}

function append(text: string | undefined, codex: boolean, url: string): string {
  if (codex) {
    const eol = text?.includes('\r\n') ? '\r\n' : '\n';
    const prefix = text ? text + (text.endsWith('\n') ? eol : eol + eol) : '';
    return prefix + '[mcp_servers.synaptex]' + eol + 'url = ' + JSON.stringify(url) + eol;
  }
  const synaptex = { type: 'http', url };
  if (text === undefined) return serializeConfig({ mcpServers: { synaptex } });
  // 只插入新字段，保留其它服务器的精度、空白和转义。
  return applyEdits(text, modify(text, ['mcpServers', 'synaptex'], synaptex, {}));
}

function inspect(root: string, url: string, target: Target, connect: boolean): ProjectAgent {
  try {
    const file = path.join(root, target.path);
    const codex = target.id === 'codex';
    const original = readProjectFile(root, file);
    if (connected(original, codex, url)) return { ...target, connected: true };
    const next = append(original, codex, url);
    if (Buffer.byteLength(next) > maxBytes || !connected(next, codex, url)) {
      throw new ProjectFileError('无法安全合并配置，请手动检查。');
    }
    if (connect) {
      writeConfigAtomic(file, next, {
        fs: {
          ...nodeFileOps,
          rename(from, to) {
            if (readProjectFile(root, file) !== original) throw new Error('配置已变化');
            nodeFileOps.rename(from, to);
          },
        },
      });
    }
    return { ...target, connected: connect };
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
    return !!dir && dir.isDirectory() && !dir.isSymbolicLink();
  } catch {
    return false;
  }
}

export function projectAgents(root: string, url: string): ProjectAgent[] {
  return targets.filter(target => hasAgentDirectory(root, target))
    .map(target => inspect(root, url, target, false));
}

export function connectProjectAgent(root: string, url: string, id: string): void {
  const target = targets.find(item => item.id === id);
  if (!target) throw new ProjectFileError('不支持该项目接入方式。');
  if (!hasAgentDirectory(root, target)) {
    throw new ProjectFileError('项目目录 .' + target.id + ' 不存在或是链接，请刷新状态。');
  }
  const result = inspect(root, url, target, true);
  if (result.error) throw new ProjectFileError(result.error);
}
