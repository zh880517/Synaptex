/**
 * `<dataDir>/index.db` 的唯一路径与打开逻辑（原 `src/cli.ts` 私有 helper）。
 * 显式接收 dir，便于服务组装与测试注入临时目录；不读 env、不落盘。
 *
 * T4 起服务层用 `createIndexHandle()`：启动时**不建库**（无库仍 `索引: 未构建`），
 * 只有 `POST /api/index/rebuild` 真正重建时才 `ensure()`；热应用不改 index.db。
 */
import type { EmbeddingConfig } from '../types.js';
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

/**
 * `<dataDir>/index.db` 的懒打开句柄：启动时可能不存在（**不创建文件**），重建时才 `ensure()`。
 * `current()` 会识别「文件后来出现」（另一个进程建了库 / 本进程重建），不缓存「不存在」。
 */
export interface IndexStoreHandle {
  readonly dir: string;
  readonly file: string;
  /** 当前已打开的 store；文件不存在 → undefined（**不创建**）。 */
  current(): IndexStore | undefined;
  /** 打开或创建（幂等、同步）；失败原样抛。 */
  ensure(): IndexStore;
  /** 关闭并复位（可重复调用；close 时用）。 */
  close(): void;
}

/** 创建懒打开句柄；同一 handle 只持有一个打开的 `IndexStore`（重复 `current()` 不重开）。 */
export function createIndexHandle(dir: string, embedding?: () => EmbeddingConfig): IndexStoreHandle {
  const resolved = path.resolve(dir);
  const file = indexPath(resolved);
  let store: IndexStore | undefined;
  // close() 之后不得再自动重开（审查 F5）：句柄生命周期属于 startService，关闭即终止。
  let closed = false;

  const open = (): IndexStore => {
    if (closed) throw new Error('索引句柄已关闭：不能在服务关闭后打开 index.db');
    if (store === undefined) {
      const opened = new IndexStore(file);
      try {
        if (embedding) opened.embedded.configure(embedding());
        store = opened;
      } catch (error) {
        opened.close();
        throw error;
      }
    }
    return store;
  };

  return {
    dir: resolved,
    file,
    current() {
      if (closed) return undefined;
      if (store !== undefined) return store;
      if (!existsSync(file)) return undefined;
      return open();
    },
    ensure() {
      return open();
    },
    close() {
      const current = store;
      store = undefined;
      closed = true;
      current?.close();
    },
  };
}
