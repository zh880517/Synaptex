import { distillAnswer, type AnswerSection } from './answer/distill.js';
import { computeUnitBoosts, type UnitSignalSource } from './units/signals.js';
import { parseSections, rankSections } from './kb/section.js';
import type { GraphSignalSource } from './graph/signals.js';
import type { GatewayConfig, GatewayRunner, KbClient, SearchHit, SearchResponse, SectionStore } from './types.js';

/**
 * M0 检索网关：OpenViking 取候选 → KB section 级重排 → 输出章节指针。
 *
 * 有持久化索引时：find 只取候选（read_content=false），section 从索引读取；
 * 没有索引时：find 直接带 content，按原评测口径在线切 section。
 */

export interface GatewayOptions {
  client: KbClient;
  config: GatewayConfig;
  sections?: SectionStore;
  units?: UnitSignalSource;
  graph?: GraphSignalSource;
}

const DEFAULT_CANDIDATE_LIMIT = 20;
const MAX_ERROR_LENGTH = 300;

export class Gateway implements GatewayRunner {
  private readonly client: KbClient;
  private readonly config: GatewayConfig;
  private readonly sections: SectionStore | undefined;
  private readonly units: UnitSignalSource | undefined;
  private readonly graph: GraphSignalSource | undefined;

  constructor(options: GatewayOptions) {
    if (!options || !options.client) throw new Error('Gateway 需要 client');
    if (!options.config) throw new Error('Gateway 需要 config');
    this.client = options.client;
    this.config = options.config;
    this.sections = options.sections;
    this.units = options.units;
    this.graph = options.graph;
  }

  async search(query: string, topK?: number): Promise<SearchResponse> {
    const startedAt = performance.now();
    const latencyMs = (): number => Math.round(performance.now() - startedAt);
    const trimmed = typeof query === 'string' ? query.trim() : '';
    if (!trimmed) {
      // 空查询没有检索意义，直接返回空结果（不计 degraded）。
      return { query, results: [], latencyMs: latencyMs(), degraded: false };
    }
    try {
      const docs = await this.client.find(trimmed, {
        limit: positiveInt(this.config.candidateLimit, DEFAULT_CANDIDATE_LIMIT),
        readContent: this.sections === undefined,
      });
      // 索引命中但缺 section 的文档，回退到 readContent 补读（索引尚未刷新时）。
      const readContent = this.client.readContent?.bind(this.client);
      if (this.sections && readContent) {
        for (const doc of docs) {
          if (this.sections.getSections(doc.uri) !== null) continue;
          if (typeof doc.content === 'string') continue;
          try {
            doc.content = await readContent(doc.uri);
          } catch {
            // 单篇回填失败不影响其他候选。
          }
        }
      }
      const unitBoosts = this.units
        ? computeUnitBoosts(trimmed, this.units.listActive(), this.config.unitWeight ?? 0)
        : undefined;
      const graphBoosts = this.graph ? this.graph.computeBoosts(trimmed) : undefined;
      const boosts = mergeBoosts(unitBoosts, graphBoosts);
      const results = rankSections(
        trimmed,
        docs,
        this.config,
        topK,
        this.sections ? (uri) => this.sections!.getSections(uri) : undefined,
        boosts,
      );
      const answer = buildAnswer(trimmed, results, docs, this.sections);
      return { query, results, latencyMs: latencyMs(), degraded: false, answer };
    } catch (error) {
      return {
        query,
        results: [],
        latencyMs: latencyMs(),
        degraded: true,
        error: describeError(error),
      };
    }
  }
}

function positiveInt(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, MAX_ERROR_LENGTH);
}

function mergeBoosts(
  first: ReadonlyMap<string, number> | undefined,
  second: ReadonlyMap<string, number> | undefined,
): ReadonlyMap<string, number> | undefined {
  if (!first && !second) return undefined;
  const merged = new Map<string, number>();
  for (const map of [first, second]) {
    if (!map) continue;
    for (const [key, value] of map) merged.set(key, (merged.get(key) ?? 0) + value);
  }
  return merged;
}

function buildAnswer(
  query: string,
  results: readonly SearchHit[],
  docs: readonly { uri: string; content?: string }[],
  store: SectionStore | undefined,
): SearchResponse['answer'] {
  if (results.length === 0) return undefined;
  const docsByUri = new Map(docs.map((doc) => [doc.uri, doc]));
  const sections: AnswerSection[] = [];
  for (const result of results) {
    let text: string | undefined;
    if (store) {
      text = store.getSections(result.uri)?.find((section) => section.heading === result.heading)?.text;
    } else {
      const content = docsByUri.get(result.uri)?.content;
      if (typeof content === 'string') {
        text = parseSections(result.uri, content).find((section) => section.heading === result.heading)?.text;
      }
    }
    if (typeof text === 'string' && text.trim()) {
      sections.push({ uri: result.uri, heading: result.heading, text });
    }
  }
  if (sections.length === 0) return undefined;
  return distillAnswer(query, sections);
}
