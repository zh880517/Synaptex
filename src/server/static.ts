/**
 * `web/` 目录服务（T5）：页路由 + 静态资源解析 + 防穿越。
 *
 * 安全边界（t5-plan §4.1）：
 * - 页路由是**精确表**（`/`、`/settings`），不参与任何路径算术；
 *   `/sessions` 不再有独立旧页：`routes-console.ts` 把它 302 到 `/settings#sessions`（服务台会话视图）；
 * - 资源路径只解码一次；显式拒绝 NUL、盘符/ADS（`:`）、UNC（`\\`），再对 `path.resolve`
 *   结果做 `WEB_ROOT` 前缀断言（Windows 绝对路径段/反斜杠会覆盖 base，必须断言）；
 * - 扩展名白名单：不在表内一律视为不存在（`.json` 不在白名单——`web/` 没有 JSON 资产，
 *   `config.json` 之类的配置/密钥文件即使被拷进 `web/` 也不会被服务）；
 * - 读取前解析 `WEB_ROOT` 和资源的物理路径，拒绝指向 `web/` 之外的符号链接或 junction。
 */
import { realpath, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 仓库 `web/` 绝对目录：编译后位于 `dist/src/server/static.js` → 上三级 = 仓库根。
 * 用 `dirname(index.html 的 URL)` 而不是目录 URL：目录 URL 的 fileURLToPath 带尾分隔符，
 * 拼接后再做前缀断言容易多一个分隔符。
 */
export const WEB_ROOT = path.dirname(fileURLToPath(new URL('../../../web/index.html', import.meta.url)));

/** 精确页路由（无路径算术，天然免疫穿越）。 */
export const PAGE_ROUTES: ReadonlyMap<string, string> = new Map([
  ['/', 'index.html'],
  ['/settings', 'settings.html'],
]);

/** 扩展名 → MIME（白名单：不在表内一律 404；**不含** `.json`，见文件头安全边界）。 */
export const ASSET_MIME: ReadonlyMap<string, string> = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.webp', 'image/webp'],
]);

export interface WebAsset {
  readonly file: string;
  readonly mime: string;
}

/** 判断已解析的物理路径是否严格位于资源根目录之下。 */
export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '' || path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

/** 按扩展名白名单给文件配 MIME；不在白名单 → undefined。 */
function assetOf(file: string): WebAsset | undefined {
  const mime = ASSET_MIME.get(path.extname(file).toLowerCase());
  return mime === undefined ? undefined : { file, mime };
}

/** 精确页路由解析；非页路由 → undefined。 */
export function resolvePage(pathname: string): WebAsset | undefined {
  const file = PAGE_ROUTES.get(pathname);
  if (file === undefined) return undefined;
  return assetOf(path.join(WEB_ROOT, file));
}

/**
 * 资源路径解析（防穿越 + 白名单）；非法/越界 → undefined（调用方统一走 404）。
 * 只解码一次：`%252e%252e` 解码得 `%2e%2e`，作为字面文件名落进 `web/`（不存在 → 404），
 * 不会二次解码成 `..`。
 */
export function resolveAsset(pathname: string): WebAsset | undefined {
  // ① 原始形态就含 NUL 编码：先拒（解码后 NUL 是前缀断言唯一拦不住的载荷）。
  if (pathname.includes('%00')) return undefined;
  // ② 只解码一次；非法百分号编码 → 不存在的资源。
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  // ③ 解码后 NUL / 盘符 / ADS / UNC（`\\server\share`）显式拒绝。
  if (decoded.includes('\0')) return undefined;
  if (decoded.includes(':')) return undefined;
  if (decoded.startsWith('\\') || decoded.startsWith('//')) return undefined;
  // ④ 相对路径：去掉前导分隔符；空路径不是资源。
  const rel = decoded.replace(/^\/+/, '');
  if (rel === '') return undefined;
  // ⑤ 解析 + 前缀断言（Windows 绝对路径段/`..` 会逃出 WEB_ROOT）。
  const file = path.resolve(WEB_ROOT, rel);
  if (file !== WEB_ROOT && !file.startsWith(WEB_ROOT + path.sep)) return undefined;
  if (file.includes('\0')) return undefined;
  // ⑥ 扩展名白名单（放在最后：越界路径一律当不存在，不泄漏「存在但扩展名不对」）。
  return assetOf(file);
}

/** 读文件；ENOENT/EISDIR/EACCES 等一律 undefined（调用方 404）。 */
export async function readWebAsset(asset: WebAsset): Promise<Buffer | undefined> {
  try {
    const [physicalRoot, physicalFile] = await Promise.all([
      realpath(WEB_ROOT),
      realpath(asset.file),
    ]);
    if (!isPathInside(physicalRoot, physicalFile)) return undefined;
    return await readFile(physicalFile);
  } catch {
    return undefined;
  }
}
