import { createHash } from 'node:crypto';
import { parseSections } from '../kb/section.js';
import type { KbClient, KbFileRef } from '../types.js';
import type { IndexStore } from './store.js';

export interface BuildIndexOptions {
  /** 本次构建归属的 source；缺省 'default'（旧单 KB 行为）。 */
  sourceId?: string;
  /** 本次构建归属的 project；缺省 ''。 */
  project?: string;
  /** 并发读取文档数；OpenViking 本地服务，4~6 足够。 */
  concurrency?: number;
  /** 进度回调；失败文档不阻塞其他文档。 */
  onProgress?: (progress: { done: number; total: number; uri: string; skipped: boolean; failed: boolean }) => void;
}

export interface BuildIndexResult {
  /** 本次构建的 source；多 source 时 CLI 据此逐 source 输出。 */
  sourceId: string;
  total: number;
  indexed: number;
  skipped: number;
  removed: number;
  failed: Array<{ uri: string; error: string }>;
  /** 本 source 的文档/章节数（不是全库计数）。 */
  documents: number;
  sections: number;
}

/**
 * 从 OpenViking 全量/增量拉 KB 文档并写入 SQLite 章节索引。
 *
 * 增量：modTime + size 未变则跳过读取；否则读正文算 sha256，未变仍跳过；
 * 文档消失则从索引删除（sections 级联）。单篇失败只记录，不中断整批。
 * 多 source：documents 归属由 options.sourceId/project 决定；skip 时旧归属不同则
 * touchOwnership 接管，不重读正文；deleteMissing 只清本 source 的消失文档。
 */
export async function buildIndex(
  client: KbClient,
  store: IndexStore,
  options: BuildIndexOptions = {},
): Promise<BuildIndexResult> {
  if (!client.listFiles) throw new Error('KbClient 未实现 listFiles');
  if (!client.readContent) throw new Error('KbClient 未实现 readContent');
  const listFiles = client.listFiles.bind(client);
  const readContent = client.readContent.bind(client);
  const sourceId = options.sourceId ?? 'default';
  const project = options.project ?? '';

  const files = await listFiles();
  const present = new Set(files.map((file) => file.uri));
  const concurrency = Math.max(1, Math.min(8, Math.floor(options.concurrency ?? 4)));
  const result: BuildIndexResult = {
    sourceId,
    total: files.length,
    indexed: 0,
    skipped: 0,
    removed: 0,
    failed: [],
    documents: 0,
    sections: 0,
  };

  let nextIndex = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= files.length) return;
      const file = files[index];
      if (!file) return;
      try {
        const existing = store.getDocument(file.uri);
        if (existing && existing.modTime === file.modTime && existing.size === file.size) {
          takeOwnership(store, existing, file.uri, sourceId, project);
          result.skipped += 1;
          done += 1;
          options.onProgress?.({ done, total: files.length, uri: file.uri, skipped: true, failed: false });
          continue;
        }
        const content = await readContent(file.uri);
        const contentHash = sha256(content);
        if (existing && existing.contentHash === contentHash) {
          takeOwnership(store, existing, file.uri, sourceId, project);
          result.skipped += 1;
          done += 1;
          options.onProgress?.({ done, total: files.length, uri: file.uri, skipped: true, failed: false });
          continue;
        }
        const sections = parseSections(file.uri, content);
        store.upsertDocument(file.uri, contentHash, file.modTime, file.size, content, sections, sourceId, project);
        result.indexed += 1;
        done += 1;
        options.onProgress?.({ done, total: files.length, uri: file.uri, skipped: false, failed: false });
      } catch (error) {
        result.failed.push({ uri: file.uri, error: error instanceof Error ? error.message : String(error) });
        done += 1;
        options.onProgress?.({ done, total: files.length, uri: file.uri, skipped: false, failed: true });
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  result.removed = store.deleteMissing(present, sourceId);
  const sourceCounts = store.countsBySource().find((item) => item.sourceId === sourceId);
  result.documents = sourceCounts?.documents ?? 0;
  result.sections = sourceCounts?.sections ?? 0;
  return result;
}

/** skip 分支：归属与本次构建不一致时接管，避免旧库/改配置后文档留在错误 source。 */
function takeOwnership(
  store: IndexStore,
  existing: { sourceId: string; project: string },
  uri: string,
  sourceId: string,
  project: string,
): void {
  if (existing.sourceId === sourceId && existing.project === project) return;
  store.touchOwnership(uri, sourceId, project);
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 供测试/状态展示：把文件清单转成可读摘要。 */
export function summarizeFiles(files: readonly KbFileRef[]): { total: number; withModTime: number } {
  return {
    total: files.length,
    withModTime: files.filter((file) => typeof file.modTime === 'string' && file.modTime.length > 0).length,
  };
}
