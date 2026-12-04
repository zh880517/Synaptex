import { tokenize } from '../kb/section.js';
import type { UnitRecord } from '../units/types.js';
import type { GraphEdge, GraphStore } from './store.js';

export interface BuildGraphResult {
  units: number;
  edges: number;
  byKind: Record<GraphEdge['kind'], number>;
}

const ANCHOR_WEIGHT = 0.8;
const SOURCE_WEIGHT = 0.15;
const LEXICAL_MIN = 0.25;
const MAX_PER_KIND = 8;

/**
 * 从 active units 建最小 Engram 图：
 * - anchor：共享文件/行号锚点；
 * - lexical：trigger/summary/detail 词面 Jaccard ≥ 0.25；
 * - source：同一 KB 文档。
 * 边双向写入，每类邻居最多 8 个，防止单点爆炸。
 */
export function buildGraph(units: readonly UnitRecord[], store: GraphStore): BuildGraphResult {
  const active = units.filter((unit) => unit.status === 'active');
  const edges = new Map<string, GraphEdge>();
  const tokenCache = new Map<string, Set<string>>();
  const tokensOf = (unit: UnitRecord): Set<string> => {
    let tokens = tokenCache.get(unit.id);
    if (!tokens) {
      tokens = tokenize(`${unit.triggerWhen}\n${unit.spikeSummary}\n${unit.detail.slice(0, 800)}`);
      tokenCache.set(unit.id, tokens);
    }
    return tokens;
  };
  const addEdge = (sourceId: string, targetId: string, kind: GraphEdge['kind'], weight: number): void => {
    if (sourceId === targetId) return;
    const key = `${sourceId}\u0000${targetId}\u0000${kind}`;
    const previous = edges.get(key);
    if (!previous || previous.weight < weight) {
      edges.set(key, { sourceId, targetId, kind, weight });
    }
  };

  const byAnchor = new Map<string, string[]>();
  const bySource = new Map<string, string[]>();
  for (const unit of active) {
    for (const anchor of unit.anchors) {
      const value = normalizeAnchor(anchor.value);
      if (!value) continue;
      const list = byAnchor.get(value) ?? [];
      list.push(unit.id);
      byAnchor.set(value, list);
    }
    const list = bySource.get(unit.source.uri) ?? [];
    list.push(unit.id);
    bySource.set(unit.source.uri, list);
  }

  for (const ids of byAnchor.values()) {
    connectClique(ids, MAX_PER_KIND, (a, b) => {
      addEdge(a, b, 'anchor', ANCHOR_WEIGHT);
      addEdge(b, a, 'anchor', ANCHOR_WEIGHT);
    });
  }
  for (const ids of bySource.values()) {
    connectClique(ids, MAX_PER_KIND, (a, b) => {
      addEdge(a, b, 'source', SOURCE_WEIGHT);
      addEdge(b, a, 'source', SOURCE_WEIGHT);
    });
  }

  const lexicalNeighbors = new Map<string, Array<{ id: string; weight: number }>>();
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const a = active[i];
      const b = active[j];
      if (!a || !b) continue;
      const similarity = jaccard(tokensOf(a), tokensOf(b));
      if (similarity < LEXICAL_MIN) continue;
      const weight = Math.min(0.9, 0.35 + 0.65 * similarity);
      pushNeighbor(lexicalNeighbors, a.id, b.id, weight);
      pushNeighbor(lexicalNeighbors, b.id, a.id, weight);
    }
  }
  for (const [sourceId, neighbors] of lexicalNeighbors) {
    neighbors.sort((a, b) => b.weight - a.weight);
    for (const neighbor of neighbors.slice(0, MAX_PER_KIND)) {
      addEdge(sourceId, neighbor.id, 'lexical', neighbor.weight);
      addEdge(neighbor.id, sourceId, 'lexical', neighbor.weight);
    }
  }

  const allEdges = [...edges.values()];
  store.replace(allEdges);
  const byKind: Record<GraphEdge['kind'], number> = { source: 0, anchor: 0, lexical: 0 };
  for (const edge of allEdges) byKind[edge.kind] += 1;
  return { units: active.length, edges: allEdges.length, byKind };
}

function normalizeAnchor(value: string): string {
  return value.trim().toLowerCase().replace(/:\d+(?:-\d+)?$/, '');
}

function connectClique(ids: readonly string[], max: number, connect: (a: string, b: string) => void): void {
  const capped = ids.slice(0, max);
  for (let i = 0; i < capped.length; i += 1) {
    for (let j = i + 1; j < capped.length; j += 1) {
      const a = capped[i];
      const b = capped[j];
      if (a && b) connect(a, b);
    }
  }
}

function pushNeighbor(
  map: Map<string, Array<{ id: string; weight: number }>>,
  source: string,
  target: string,
  weight: number,
): void {
  const list = map.get(source) ?? [];
  list.push({ id: target, weight });
  map.set(source, list);
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}
