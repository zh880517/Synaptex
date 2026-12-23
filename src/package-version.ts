/**
 * 包版本（`package.json#version`）的唯一读取点：HTTP 概览与 MCP `serverInfo` 共用。
 * 读取失败返回 `'unknown'`（不能让版本探测影响服务启动）；模块级缓存。
 */
import { readFileSync } from 'node:fs';

let cachedVersion: string | undefined;

/** 读仓库/安装包根 `package.json` 的 version；失败 → `'unknown'`；模块级缓存。 */
export function packageVersion(): string {
  if (process.env.SYNAPTEX_WINDOWS_EXE && process.env.SYNAPTEX_RELEASE_VERSION) {
    return process.env.SYNAPTEX_RELEASE_VERSION;
  }
  if (cachedVersion !== undefined) return cachedVersion;
  let version = 'unknown';
  try {
    // 编译后位于 dist/src/package-version.js：../../package.json 是包根（仓库或 node_modules/@synaptex/cli）。
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version !== '') version = parsed.version;
  } catch {
    version = 'unknown';
  }
  cachedVersion = version;
  return version;
}
