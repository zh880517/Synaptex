/**
 * 测试临时目录工厂 + 路径守卫。
 *
 * 安全背景（2026-12-05 事故）：测试/探针曾把临时目录建在用户目录（%TEMP%、$HOME），
 * 一次错误清理递归删除了真实用户目录。硬规则：运行期临时文件只允许落在 `<repo>/.tmp/`。
 * 本文件是该规则的唯一入口，禁止在测试里直接调用 os 的临时/主目录 API。
 *
 * 收紧后的能力边界：
 * - 创建：`makeTempDir` 只允许在 `TEMP_ROOT`（`<repo>/.tmp/tests`）之下创建，prefix 做净化；
 * - 删除：`cleanupTempDir` 只允许删除 `TEMP_ROOT` **严格之下**的路径（`TEMP_ROOT` 本身也拒绝），
 *   且删除动作由可注入的 `TempDirRemover` 执行，便于测试断言“未发起任何删除”。
 * - `isInsideWorkspace` / `assertInsideWorkspace` 仍导出，仅作为“位于工作区内”的纯判定，
 *   **不再**是删除能力的边界。
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = '@synaptex/cli';

/** 从 startDir 向上找 package.json 且 name === '@synaptex/cli' 的目录。 */
function findWorkspaceRoot(startDir: string): string {
  let current = path.resolve(startDir);
  for (;;) {
    const packageFile = path.join(current, 'package.json');
    if (existsSync(packageFile)) {
      try {
        const parsed = JSON.parse(readFileSync(packageFile, 'utf8')) as { name?: unknown };
        if (parsed.name === PACKAGE_NAME) return current;
      } catch {
        // 损坏/非 JSON 的 package.json 不认，继续向上。
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(`找不到 name=${PACKAGE_NAME} 的 package.json（起点: ${path.resolve(startDir)}）`);
    }
    current = parent;
  }
}

/** 仓库根目录（本文件位于 `<root>/tests/helpers/`）。 */
export const WORKSPACE_ROOT = findWorkspaceRoot(path.dirname(fileURLToPath(import.meta.url)));

/** 测试临时目录根：`<repo>/.tmp/tests`（已被 .gitignore 忽略）。 */
export const TEMP_ROOT = path.join(WORKSPACE_ROOT, '.tmp', 'tests');

/** 删除器：接收已解析的绝对路径；默认递归强制删除。测试可注入 spy 断言“未调用删除”。 */
export type TempDirRemover = (target: string) => void;

const defaultTempDirRemover: TempDirRemover = (target) => {
  rmSync(target, { recursive: true, force: true });
};

/** 解析后 target 是否**严格**位于 root 之下（不包含 root 本身，也不允许 `..` 逃逸/异盘）。 */
function isStrictlyInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (relative === '') return false;
  if (path.isAbsolute(relative)) return false;
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false;
  return true;
}

/** 解析现有路径的物理前缀，并把尚不存在的尾段接回去。 */
function physicalPath(target: string): string {
  let current = path.resolve(target);
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return path.join(real, ...suffix.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

/** TEMP_ROOT 及其父级必须实际位于工作区内，不能借符号链接把写入导出。 */
function assertSafeTempRoot(): string {
  const workspace = physicalPath(WORKSPACE_ROOT);
  const tempRoot = physicalPath(TEMP_ROOT);
  if (!isStrictlyInside(workspace, tempRoot)) {
    throw new Error(`测试临时目录根不能通过符号链接离开工作区：TEMP_ROOT=${TEMP_ROOT}；实际=${tempRoot}`);
  }
  return tempRoot;
}

/** 断言 p 严格位于 TEMP_ROOT 之下并返回解析后的绝对路径；否则抛错。 */
function assertStrictlyInsideTempRoot(p: string, label: string): string {
  const resolved = path.resolve(p);
  if (!isStrictlyInside(TEMP_ROOT, resolved)) {
    throw new Error(`${label} 必须严格位于测试临时目录根（TEMP_ROOT）之下：目标=${resolved}；TEMP_ROOT=${TEMP_ROOT}`);
  }
  const tempRoot = assertSafeTempRoot();
  const physical = physicalPath(resolved);
  if (!isStrictlyInside(tempRoot, physical)) {
    throw new Error(`${label} 不能通过符号链接离开测试临时目录根：目标=${resolved}；实际=${physical}`);
  }
  return resolved;
}

/** prefix 净化：非空、不含路径分隔符、不是 `.`/`..`、不含 NUL。 */
function assertValidTempPrefix(prefix: string): void {
  if (prefix.length === 0) throw new Error('makeTempDir prefix 不能为空');
  if (prefix.includes('/') || prefix.includes('\\')) {
    throw new Error(`makeTempDir prefix 不能包含路径分隔符：${prefix}`);
  }
  if (prefix === '.' || prefix === '..') throw new Error(`makeTempDir prefix 不能是 . 或 ..：${prefix}`);
  if (prefix.includes('\0')) throw new Error('makeTempDir prefix 不能包含 NUL 字符');
}

/** 解析为绝对路径后是否位于 WORKSPACE_ROOT 之内（不包含 WORKSPACE_ROOT 本身）。 */
export function isInsideWorkspace(p: string): boolean {
  const relative = path.relative(WORKSPACE_ROOT, path.resolve(p));
  if (relative === '') return false;
  if (path.isAbsolute(relative)) return false;
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false;
  return true;
}

/** 断言 p 在工作区内并返回解析后的绝对路径；否则抛错。 */
export function assertInsideWorkspace(p: string, label = 'path'): string {
  const resolved = path.resolve(p);
  if (!isInsideWorkspace(resolved)) {
    throw new Error(`${label} 必须位于工作区内：目标=${resolved}；WORKSPACE_ROOT=${WORKSPACE_ROOT}`);
  }
  return resolved;
}

/**
 * 创建测试临时目录，只允许落在 `TEMP_ROOT`（`<repo>/.tmp/tests`）之下。
 * - prefix 净化：非空、不含 `/` `\`、不是 `.`/`..`、不含 NUL；
 * - parent 若传入，必须**严格**位于 `TEMP_ROOT` 之下（`TEMP_ROOT` 本身也拒绝）；
 * - 创建结果再次断言严格位于 `TEMP_ROOT` 之下。
 * 返回绝对路径；任一断言失败抛 Error（不会创建到非法位置）。
 */
export function makeTempDir(prefix = 'synaptex-test-', parent?: string): string {
  assertValidTempPrefix(prefix);
  const tempRoot = assertSafeTempRoot();
  const base = parent === undefined ? TEMP_ROOT : assertStrictlyInsideTempRoot(parent, 'makeTempDir parent');
  mkdirSync(base, { recursive: true });
  const physicalBase = physicalPath(base);
  if (parent === undefined ? physicalBase !== tempRoot : !isStrictlyInside(tempRoot, physicalBase)) {
    throw new Error(`makeTempDir parent 不能通过符号链接离开测试临时目录根：目标=${base}；实际=${physicalBase}`);
  }
  const created = mkdtempSync(path.join(base, prefix));
  return assertStrictlyInsideTempRoot(created, 'makeTempDir result');
}

/**
 * 删除测试临时目录。只允许删除 `TEMP_ROOT` **严格之下**的路径；
 * `TEMP_ROOT` 本身、工作区内其它目录、工作区外路径一律抛错拒绝，且**不调用删除器**。
 * 删除器可注入（第二参数），默认递归强制删除；空字符串视为无操作。
 */
export function cleanupTempDir(dir: string, remover: TempDirRemover = defaultTempDirRemover): void {
  if (!dir) return;
  const resolved = path.resolve(dir);
  if (!isStrictlyInside(TEMP_ROOT, resolved)) {
    throw new Error(`拒绝删除测试临时目录（TEMP_ROOT）之外的路径：目标=${resolved}；TEMP_ROOT=${TEMP_ROOT}`);
  }
  try {
    if (lstatSync(resolved).isSymbolicLink()) {
      throw new Error(`拒绝删除符号链接形式的测试临时目录：目标=${resolved}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  assertStrictlyInsideTempRoot(resolved, 'cleanupTempDir');
  remover(resolved);
}
