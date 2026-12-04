import { sectionKey, tokenCoverage, tokenize } from '../kb/section.js';
import type { UnitRecord } from '../units/types.js';
import type { GraphEdge, GraphStore } from './store.js';

export interface GraphSignalSource {
  computeBoosts(query: string): Map<string, number>;
}

const MAX_SEEDS = 10;
const DECAY = [0.5, 0.3];

/** active unit 图索引 + 查询期扩散激活。 */
export class GraphSignals implements GraphSignalSource {
  private readonly units: UnitRecord[];
  private readonly neighbors: Map<string, Array<{ id: string; weight: number }>>;

  constructor(units: readonly UnitRecord[], edges: readonly GraphEdge[], private readonly weight: number) {
    this.units = units.filter((unit) => unit.status === 'active');
    this.neighbors = new Map();
    for (const edge of edges) {
      const list = this.neighbors.get(edge.sourceId) ?? [];
      list.push({ id: edge.targetId, weight: edge.weight });
      this.neighbors.set(edge.sourceId, list);
    }
  }

  static load(units: readonly UnitRecord[], store: GraphStore, weight: number): GraphSignals {
    return new GraphSignals(units, store.load(), weight);
  }

  computeBoosts(query: string): Map<string, number> {
    const boosts = new Map<string, number>();
    if (!(this.weight > 0) || this.units.length === 0) return boosts;
    const queryTokens = tokenize(query);
    if (queryTokens.size === 0) return boosts;

    const seeds: Array<{ id: string; score: number }> = [];
    for (const unit of this.units) {
      const triggerCov = tokenCoverage(queryTokens, tokenize(unit.triggerWhen));
      const summaryCov = tokenCoverage(queryTokens, tokenize(unit.spikeSummary));
      const anchorHit = unit.anchors.some((anchor) => query.toLowerCase().includes(normalizeAnchor(anchor.value)));
      const score = 0.6 * triggerCov + 0.3 * summaryCov + (anchorHit ? 0.2 : 0);
      if (score > 0) seeds.push({ id: unit.id, score });
    }
    seeds.sort((a, b) => b.score - a.score);
    const activation = new Map<string, number>();
    for (const seed of seeds.slice(0, MAX_SEEDS)) activation.set(seed.id, seed.score);

    for (const decay of DECAY) {
      const next = new Map(activation);
      for (const [id, value] of activation) {
        for (const neighbor of this.neighbors.get(id) ?? []) {
          const spread = value * neighbor.weight * decay;
          if (spread > (next.get(neighbor.id) ?? 0)) next.set(neighbor.id, spread);
        }
      }
      activation.clear();
      for (const [id, value] of next) activation.set(id, value);
    }

    const max = Math.max(0, ...activation.values());
    if (max <= 0) return boosts;
    const byId = new Map(this.units.map((unit) => [unit.id, unit]));
    for (const [id, value] of activation) {
      const unit = byId.get(id);
      if (!unit) continue;
      const key = sectionKey(unit.source.uri, unit.source.heading);
      boosts.set(key, Math.max(boosts.get(key) ?? 0, this.weight * (value / max)));
    }
    return boosts;
  }
}

function normalizeAnchor(value: string): string {
  return value.trim().toLowerCase().replace(/:\d+(?:-\d+)?$/, '');
}
