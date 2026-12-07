/**
 * `<dataDir>/index.db` 的唯一路径与打开逻辑（原 `src/cli.ts` 私有 helper）。
 * 显式接收 dir，便于服务组装与测试注入临时目录；不读 env、不落盘。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { IndexStore } from '../index/store.js';

export function indexPath(dir: string): string {
  return path.join(dir, 'index.db');
}

/** 索引文件不存在时返回 undefined（调用方按「未构建、实时查 OpenViking」处理）。 */
export function openIndex(dir: string): IndexStore | undefined {
  const file = indexPath(dir);
  if (!existsSync(file)) return undefined;
  return new IndexStore(file);
}
