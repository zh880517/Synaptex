import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { KbClient, KbDoc, KbFileRef } from '../types.js';
import { sourceOrigin } from './pointer.js';

export const MARKDOWN_URL = 'local://markdown';
const MAX_BYTES = 8 * 1024 * 1024;
const WINDOWS = process.platform === 'win32';

/** 保存配置时只检查路径形式。目录可用性由建索引时的清单操作确认。 */
export function validateMarkdownRoot(root: string): string | undefined {
  if (typeof root !== 'string' || !root.trim() || root !== root.trim() || root.includes('\0')
    || /^[\\/]{2}/.test(root) || !path.isAbsolute(root)
    || (WINDOWS && (!/^[a-z]:[\\/]/i.test(root) || /[:*?"<>|]/.test(root.slice(2))))) {
    return 'Markdown 知识库需要本机绝对目录，不能使用 UNC 或设备路径';
  }
  const resolved = path.resolve(root);
  const local = resolved.slice(path.parse(resolved).root.length);
  if (!local || !path.relative(homedir(), resolved)
    || (WINDOWS ? /^users(?:\\[^\\]+)?$/i : /^((home|Users)(\/[^/]+)?|root)$/).test(local)) {
    return 'Markdown 知识库不能直接使用盘根或用户根目录';
  }
  if (WINDOWS && local.split(path.sep).some(name => /[. ]$/.test(name))) {
    return 'Markdown 目录名末尾不能有点或空格';
  }
  return undefined;
}

function allowedName(name: string): boolean {
  return !!name && !name.startsWith('.') && name.toLowerCase() !== 'node_modules'
    && !/[/\\:\0]/.test(name) && !(WINDOWS && /[. ]$/.test(name));
}

export function isVisiblePath(relative: string): boolean {
  return relative.split('/').every(allowedName);
}

export function isMarkdownPath(relative: string): boolean {
  return /\.md$/i.test(relative) && isVisiblePath(relative);
}

async function requireDirectory(dir: string): Promise<void> {
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Markdown 目录无效或为符号链接');
}

async function optionalStat(file: string) {
  try {
    return await lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function checkSize(size: number, uri: string): void {
  if (size > MAX_BYTES) throw new Error('Markdown 文件超过 8 MiB：' + uri);
}

/** 仅建索引时访问本地目录。查询由 Gateway 在已选源的索引中完成。 */
export class MarkdownClient implements KbClient {
  readonly origin: string;
  private readonly root: string;
  private readonly prefix: string;

  constructor(
    source: { id: string; kbUri: string; baseUrl: string },
    private readonly accepts?: (relative: string) => boolean,
    private readonly descend?: (relative: string) => boolean,
  ) {
    const error = validateMarkdownRoot(source.kbUri);
    if (error) throw new Error(error);
    this.root = path.resolve(source.kbUri);
    this.prefix = 'markdown://' + encodeURIComponent(source.id) + '/';
    this.origin = sourceOrigin(source);
  }

  async find(_query: string, _options: { limit: number; readContent: boolean; signal?: AbortSignal }): Promise<KbDoc[]> {
    throw new Error('Markdown 知识库尚未建立本地索引，请先重建索引');
  }

  private async checkRoot(): Promise<void> {
    // 配置目录自身和上级路径都不允许通过符号链接或 junction 转向别处。
    let dir = path.parse(this.root).root;
    for (const part of this.root.slice(dir.length).split(path.sep)) {
      dir = path.join(dir, part);
      await requireDirectory(dir);
    }
  }

  async listFiles(signal?: AbortSignal, onDirectory?: (absolute: string) => void): Promise<KbFileRef[]> {
    signal?.throwIfAborted();
    await this.checkRoot();
    const files: KbFileRef[] = [];
    const visit = async (dir: string, prefix: string, relativeDir: string): Promise<void> => {
      signal?.throwIfAborted();
      onDirectory?.(dir);
      // 不吞掉枚举或 stat 失败，避免索引重建用不完整的清单清理原有记录。
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        signal?.throwIfAborted();
        if (!allowedName(entry.name) || entry.isSymbolicLink()) continue;
        const file = path.join(dir, entry.name);
        const uri = prefix + encodeURIComponent(entry.name);
        const relative = relativeDir + entry.name;
        if (entry.isDirectory()) {
          if (this.descend && !this.descend(relative)) continue;
          await requireDirectory(file);
          await visit(file, uri + '/', relative + '/');
        } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          if (this.accepts && !this.accepts(relative)) continue;
          const info = await lstat(file, { bigint: true });
          if (!info.isFile()) throw new Error('枚举时 Markdown 文件类型变化：' + uri);
          if (this.accepts && info.nlink !== 1n) continue;
          const size = Number(info.size);
          checkSize(size, uri);
          files.push({ uri, size, modTime: info.mtimeNs.toString() });
        }
      }
    };
    await visit(this.root, this.prefix, '');
    signal?.throwIfAborted();
    return files.sort((a, b) => a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0);
  }

  /** 单文件事件不能绕过清单过滤。仅文件消失/不在范围内返回空，根目录或 IO 故障上报。 */
  async fileRef(relative: string): Promise<KbFileRef | undefined> {
    if (!isMarkdownPath(relative) || (this.accepts && !this.accepts(relative))) return;
    await this.checkRoot();
    const names = relative.split('/');
    let dir = this.root;
    for (const name of names.slice(0, -1)) {
      dir = path.join(dir, name);
      const parent = await optionalStat(dir);
      if (!parent?.isDirectory() || parent.isSymbolicLink()) return;
    }
    const file = path.join(dir, names.at(-1)!);
    const info = await optionalStat(file);
    if (!info?.isFile() || (this.accepts && info.nlink !== 1n)) return;
    const uri = this.prefix + names.map(encodeURIComponent).join('/');
    const size = Number(info.size);
    checkSize(size, uri);
    return { uri, size, modTime: info.mtimeNs.toString() };
  }

  async readContent(uri: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (!uri.startsWith(this.prefix)) throw new Error('Markdown URI 不属于当前源');
    const names = uri.slice(this.prefix.length).split('/').map(part => {
      const name = decodeURIComponent(part);
      if (!allowedName(name) || encodeURIComponent(name) !== part) throw new Error('Markdown URI 路径无效');
      return name;
    });
    if (this.accepts && !this.accepts(names.join('/'))) throw new Error('Markdown 文件超出配置范围');
    const leaf = names.pop()!;
    if (!/\.md$/i.test(leaf)) throw new Error('只允许读取 Markdown 文件');
    await this.checkRoot();
    let dir = this.root;
    for (const name of names) {
      dir = path.join(dir, name);
      await requireDirectory(dir);
    }
    const file = path.join(dir, leaf);
    const before = await lstat(file, { bigint: true });
    if (!before.isFile() || (this.accepts && before.nlink !== 1n)) throw new Error('Markdown 目标必须是普通文件');
    checkSize(Number(before.size), uri);
    const handle = await open(file, constants.O_RDONLY | (WINDOWS ? 0 : constants.O_NOFOLLOW));
    try {
      // 枚举与读取不保证连续，再检查打开的文件与已校验的目标是同一个文件。
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || (this.accepts && info.nlink !== 1n) || before.dev !== info.dev || before.ino !== info.ino
        || path.relative(file, await realpath(file)) !== '') throw new Error('Markdown 文件路径发生变化');
      checkSize(Number(info.size), uri);
      const bytes = Buffer.alloc(Number(info.size) + 1);
      let length = 0;
      while (length < bytes.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== Number(info.size)) throw new Error('读取过程中 Markdown 文件大小发生变化');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
    } finally {
      await handle.close();
    }
  }
}
