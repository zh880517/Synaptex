import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { isMarkdownPath, isVisiblePath, validateMarkdownRoot } from '../kb/markdown.js';

const MAX_BYTES = 64 * 1024;
// 只接受相对路径及 *、?、**，不接受取反、花括号展开或扩展 glob。
const pattern = z.string().min(1).max(512).refine(value =>
  value === value.trim() && !/[\\:\0!{}\[\]()|]/.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..'
    && (!part.includes('**') || part === '**')));
const scope = z.object({
  include: z.array(pattern).min(1),
  exclude: z.array(pattern).default([]),
}).strict();
const directory = z.string().min(1).max(1024).refine(value => {
  if (path.isAbsolute(value)) return !validateMarkdownRoot(value) && !value.split(/[\\/]/).includes('..');
  const relative = value.replace(/^\.\//, '');
  return value === '.' || (value.trim() === value && isVisiblePath(relative));
});
const source = scope.extend({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
  name: z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f]+$/),
  root: directory,
  sync: z.enum(['watch', 'publish']).optional(),
});
export const schema = z.discriminatedUnion('version', [
  scope.extend({ version: z.literal(1) }),
  z.object({ version: z.literal(2), sources: z.array(source).min(1).max(32) }).strict(),
]).refine(config => config.version === 1 ||
  new Set(config.sources.map(item => item.id.toLowerCase())).size === config.sources.length);

export type DocumentScope = z.output<typeof scope>;
export type DocumentSource = z.output<typeof source>;
export type KnowledgeConfig = z.output<typeof schema>;

/** 配置、数据库及 SQLite 辅助文件不能经链接指向其他工作区或已有文件。 */
function regularFile(file: string) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1n)) {
    throw new Error(path.basename(file) + ' 必须是无链接的普通文件');
  }
  return info;
}

/** 缺失表示未启用。配置错误必须上报，不能静默换用其他知识库。 */
export function readKnowledgeConfig(root: string): KnowledgeConfig | undefined {
  const dir = path.join(root, '.synaptex');
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  if (!folder) return;
  if (!folder.isDirectory() || folder.isSymbolicLink()) throw new Error('.synaptex 必须是普通目录');
  const file = path.join(dir, 'config.json');
  const before = regularFile(file);
  if (!before) return;
  const error = validateMarkdownRoot(root);
  if (error) throw new Error(error);
  if (path.relative(dir, realpathSync.native(dir)) !== '') throw new Error('工作区不能经过链接');
  for (const suffix of ['', '-wal', '-shm', '-journal']) regularFile(path.join(dir, 'index.db' + suffix));
  if (before.size > BigInt(MAX_BYTES)) throw new Error('.synaptex/config.json 超过 64 KiB');
  const fd = openSync(file, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.dev !== before.dev || info.ino !== before.ino
      || info.size !== before.size || path.relative(file, realpathSync.native(file)) !== '') {
      throw new Error('.synaptex/config.json 读取期间发生变化');
    }
    const bytes = Buffer.alloc(Number(info.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length !== Number(info.size)) throw new Error('.synaptex/config.json 读取不完整');
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
    } catch {
      throw new Error('.synaptex/config.json 必须为 UTF-8 JSON');
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new Error('.synaptex/config.json 配置无效：' + (parsed.error.issues[0]?.path.join('.') || 'version/include/exclude'));
    }
    return parsed.data;
  } finally {
    closeSync(fd);
  }
}

// matchesGlob 对大小写敏感。Windows 与工作区路径键统一折叠，避免大小写变体绕开排除规则。
function matches(relative: string, glob: string): boolean {
  return process.platform === 'win32'
    ? path.matchesGlob(relative.toLowerCase(), glob.toLowerCase())
    : path.matchesGlob(relative, glob);
}

export function matchesDocument(config: DocumentScope, relative: string): boolean {
  return isMarkdownPath(relative)
    && config.include.some(glob => matches(relative, glob))
    && !config.exclude.some(glob => matches(relative, glob));
}

/** 仅剪掉确定不可能命中的目录，避免 docs 限定的工作区遍历整个工程。 */
export function mayContainDocument(config: DocumentScope, relative: string): boolean {
  if (!isVisiblePath(relative)) return false;
  if (config.exclude.some(glob => glob.endsWith('/**') && matches(relative, glob.slice(0, -3)))) return false;
  const directories = relative.split('/');
  return config.include.some(glob => {
    const parts = glob.split('/');
    for (const [index, dir] of directories.entries()) {
      if (parts[index] === '**') return true;
      if (index >= parts.length - 1 || !matches(dir, parts[index]!)) return false;
    }
    return true;
  });
}

export function documentSources(config: KnowledgeConfig): DocumentSource[] {
  if (config.version === 2) return config.sources;
  return [{ id: 'workspace', name: '工作区文档', root: '.', include: config.include, exclude: config.exclude }];
}

/** 每批发布只有一个标记。仅在请求入口读取，不监听目录，也不按定时器轮询。 */
export function publicationRevision(directory: string): string | undefined {
  const file = path.join(directory, '.synaptex-revision');
  const stat = regularFile(file);
  if (!stat) return;
  if (stat.size > 64n) throw new Error('发布标记过大');
  const fd = openSync(file, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.dev !== stat.dev || info.ino !== stat.ino ||
        path.relative(file, realpathSync.native(file))) throw new Error('发布标记读取期间发生变化');
    const bytes = Buffer.alloc(65);
    const n = readSync(fd, bytes);
    const revision = bytes.toString('utf8', 0, n).trim();
    if (n !== Number(stat.size) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(revision)) {
      throw new Error('无效的 .synaptex-revision 发布标记');
    }
    return revision;
  } finally { closeSync(fd); }
}
