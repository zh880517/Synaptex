import { createHash } from 'node:crypto';
import type { KbSection } from '../types.js';
import type { DraftUnit, ExtractionStats, UnitRecord, UnitScope } from './types.js';
import type { UnitStore } from './store.js';

export interface UnitExtractor {
  readonly name: string;
  extract(section: KbSection): Promise<DraftUnit> | DraftUnit;
}

export interface ExtractionOptions {
  project: string;
  scope: UnitScope;
  limit?: number;
  /** 忽略 sourceHash/extractor 幂等，强制重生成。 */
  force?: boolean;
  /** LLM 提取并发数；缺省 1（规则提取器可设高）。 */
  concurrency?: number;
  onProgress?: (progress: { done: number; total: number; created: boolean; skipped: boolean; failed?: boolean }) => void;
}

/**
 * section → staging unit。幂等键是 section 内容 hash：
 * 同 section 内容不变则跳过（rejected 也保留，避免自动复活）。
 */
export async function extractSections(
  sections: readonly KbSection[],
  store: UnitStore,
  extractor: UnitExtractor,
  options: ExtractionOptions,
): Promise<ExtractionStats> {
  const limit = options.limit === undefined ? sections.length : Math.max(0, Math.floor(options.limit));
  const selected = sections.slice(0, limit);
  const stats: ExtractionStats = {
    sections: selected.length,
    created: 0,
    updated: 0,
    skipped: 0,
    units: 0,
    failed: [],
  };
  let nextIndex = 0;
  let done = 0;
  const concurrency = Math.max(1, Math.min(8, Math.floor(options.concurrency ?? 1)));
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= selected.length) return;
      const section = selected[index];
      if (!section) return;
      const sourceHash = sha256(`${section.uri}\n${section.heading}\n${section.text}`);
      const existing = store.getBySource(section.uri, section.heading);
      if (!options.force && existing && existing.sourceHash === sourceHash && existing.extractor === extractor.name) {
        stats.skipped += 1;
        done += 1;
        options.onProgress?.({ done, total: selected.length, created: false, skipped: true });
        continue;
      }
      let draft;
      try {
        draft = await extractor.extract(section);
      } catch (error) {
        stats.failed.push({
          uri: section.uri,
          heading: section.heading,
          error: error instanceof Error ? error.message : String(error),
        });
        done += 1;
        options.onProgress?.({ done, total: selected.length, created: false, skipped: false, failed: true });
        continue;
      }
      const now = Date.now();
      const record: UnitRecord = {
        ...draft,
        id: unitId(section.uri, section.heading),
        project: options.project,
        scope: options.scope,
        sourceHash,
        extractor: extractor.name,
        status: 'draft',
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      store.upsertDraft(record);
      if (existing) stats.updated += 1;
      else stats.created += 1;
      stats.units += 1;
      done += 1;
      options.onProgress?.({ done, total: selected.length, created: !existing, skipped: false });
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return stats;
}

function unitId(uri: string, heading: string): string {
  return `unit_${sha256(`${uri}\n${heading}`).slice(0, 16)}`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
