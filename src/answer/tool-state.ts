import type { AnswerBudget } from '../types.js';

/** 单次 answer 请求内的工具预算、section 缓存与 search 结果缓存。 */
export class ToolState {
  private readonly budget: AnswerBudget;
  private toolCalls = 0;
  private searchCalls = 0;
  private expandCalls = 0;
  private searchCacheHits = 0;
  private readonly sectionCache = new Map<string, string>();
  private readonly searchCache = new Map<string, string>();

  constructor(budget: AnswerBudget) {
    this.budget = budget;
  }

  allowToolCall(): { ok: true } | { ok: false; reason: string } {
    if (this.toolCalls >= this.budget.maxToolCalls) {
      return { ok: false, reason: `tool call budget exceeded (${this.budget.maxToolCalls})` };
    }
    this.toolCalls += 1;
    return { ok: true };
  }

  allowSearch(): { ok: true } | { ok: false; reason: string } {
    const gate = this.allowToolCall();
    if (!gate.ok) return gate;
    if (this.searchCalls >= this.budget.maxSearchCalls) {
      return { ok: false, reason: `search budget exceeded (${this.budget.maxSearchCalls})` };
    }
    this.searchCalls += 1;
    return { ok: true };
  }

  allowExpand(): { ok: true } | { ok: false; reason: string } {
    const gate = this.allowToolCall();
    if (!gate.ok) return gate;
    if (this.expandCalls >= this.budget.maxExpandCalls) {
      return { ok: false, reason: `expand budget exceeded (${this.budget.maxExpandCalls})` };
    }
    this.expandCalls += 1;
    return { ok: true };
  }

  cachedSection(uri: string, heading: string): string | undefined {
    return this.sectionCache.get(cacheKey(uri, heading));
  }

  cacheSection(uri: string, heading: string, text: string): void {
    this.sectionCache.set(cacheKey(uri, heading), text);
  }

  /** 命中返回缓存结果并记一次 hit；未命中返回 undefined。 */
  cachedSearch(query: string): string | undefined {
    const key = searchCacheKey(query);
    const cached = this.searchCache.get(key);
    if (cached === undefined) return undefined;
    this.searchCacheHits += 1;
    return cached;
  }

  cacheSearch(query: string, result: string): void {
    this.searchCache.set(searchCacheKey(query), result);
  }

  snapshot(): { toolCalls: number; searchCalls: number; expandCalls: number; searchCacheHits: number } {
    return {
      toolCalls: this.toolCalls,
      searchCalls: this.searchCalls,
      expandCalls: this.expandCalls,
      searchCacheHits: this.searchCacheHits,
    };
  }
}

/** search 结果缓存 key：trim + 小写 + 压缩空白，避免同义查询重复打网关。 */
export function searchCacheKey(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

function cacheKey(uri: string, heading: string): string {
  return `${uri}\u0000${heading}`;
}
