import { lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isVisiblePath, validateMarkdownRoot } from '../kb/markdown.js';
import { isStrictlyInside } from '../settings/config-store.js';
import { SettingsError } from '../settings/errors.js';

function invalid(message: string): never {
  throw new SettingsError(message, { code: 'EINVALID' });
}

function privateDirectory(dir: string, dataDir?: string) {
  return dataDir && (!path.relative(dataDir, dir) || isStrictlyInside(dataDir, dir));
}

async function roots() {
  if (process.platform !== 'win32') return ['/'];
  const drives = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', letter => letter + ':\\');
  const ready = await Promise.all(drives.map(dir => lstat(dir).then(stat => stat.isDirectory(), () => false)));
  return drives.filter((_, i) => ready[i]);
}

// 仅为本机网页提供一层子目录名称。浏览不打开文件、不修改配置，也不授予索引权限。
export async function browseFolders(body: Record<string, unknown>, workspace?: string, dataDir?: string) {
  if (body.path === null) return { path: null, parent: null, selectable: false, folders: await roots(), truncated: false };
  if (typeof body.path !== 'string' || !body.path.trim()) invalid('请输入目录路径。');
  const raw = body.path.trim().replace(/^"([^"]+)"$/, '$1');
  if (!raw || /[\0\r\n]/.test(raw) || /^[\\/]{2}/.test(raw) || raw.split(/[\\/]/).includes('..')) {
    invalid('请使用本机目录路径。');
  }
  const absolute = path.isAbsolute(raw);
  if (!absolute && !workspace) invalid('请填写本机绝对路径。');
  if (process.platform === 'win32' && ((absolute && !/^[a-z]:[\\/]/i.test(raw))
    || /[:*?"<>|]/.test(absolute ? raw.slice(2) : raw) || raw.split(/[\\/]/).some(s => s !== '.' && /[. ]$/.test(s)))) {
    invalid('请使用本机目录路径。');
  }
  const dir = workspace ? path.resolve(workspace, raw) : path.resolve(raw);
  if (privateDirectory(dir, dataDir)) invalid('不能浏览服务数据目录。');
  const filter = typeof body.filter === 'string' ? body.filter.trim().toLowerCase() : '';
  const folders: string[] = [];
  let truncated = false;
  try {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(dir, await realpath(dir))) {
      invalid('请选择真实目录，不能经过链接。');
    }
    for await (const entry of await opendir(dir)) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !isVisiblePath(entry.name)
        || !entry.name.toLowerCase().includes(filter) || privateDirectory(path.join(dir, entry.name), dataDir)) continue;
      if (folders.length === 500) { truncated = true; break; }
      folders.push(entry.name);
    }
  } catch (error) {
    if (error instanceof SettingsError) throw error;
    invalid('无法打开目录，请检查路径和服务账户的读取权限。');
  }
  folders.sort(new Intl.Collator('zh-CN', { numeric: true }).compare);
  const parent = path.dirname(dir);
  return {
    path: dir, parent: parent === dir ? null : parent, folders, truncated, separator: path.sep,
    selectable: !validateMarkdownRoot(dir) && !(workspace && isStrictlyInside(dir, workspace)),
  };
}
