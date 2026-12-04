import { sectionKey, tokenCoverage, tokenize } from '../kb/section.js';
import type { UnitRecord } from './types.js';

export interface UnitSignalSource {
  listActive(): UnitRecord[];
}

/**
 * active unit → source section 的重排 boost。
 *
 * 只把 unit 当“信号”：unit 命中 query 时，给它指向的 KB section 加分；
 * 不直接返回 unit 文本，避免未经验证的 unit 污染答案。boost 上限由 unitWeight 控制。
 */
export function computeUnitBoosts(
  query: string,
  units: readonly UnitRecord[],
  weight: number,
): Map<string, number> {
  const boosts = new Map<string, number>();
  if (units.length === 0 || !(weight > 0)) return boosts;
  const queryTokens = tokenize(query);
  if (queryTokens.size === 0) return boosts;
  const normalizedQuery = query.toLowerCase();

  for (const unit of units) {
    const triggerCov = tokenCoverage(queryTokens, tokenize(unit.triggerWhen));
    const summaryCov = tokenCoverage(queryTokens, tokenize(unit.spikeSummary));
    const anchorHit = unit.anchors.some((anchor) => {
      const base = anchor.value.replace(/:\d+(?:-\d+)?$/, '').toLowerCase();
      return base.length >= 4 && normalizedQuery.includes(base);
    });
    const score = weight * (0.6 * triggerCov + 0.4 * summaryCov) + (anchorHit ? weight * 0.5 : 0);
    if (score <= 0) continue;
    const key = sectionKey(unit.source.uri, unit.source.heading);
    boosts.set(key, Math.max(boosts.get(key) ?? 0, score));
  }
  return boosts;
}
