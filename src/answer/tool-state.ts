import type { AnswerBudget } from '../types.js';
import { normalizeExactQuery } from '../cache/key.js';

/** workspace 分支额外工具限额（plan §3.5 ToolStateExtras）。 */
export interface ToolStateExtras {
  codegraphSearch?: number;
  codegraphRead?: number;
  codeGrep?: number;
}

export interface ToolStateOptions {
  unlimited?: boolean;
}

/** 单次 answer 请求内的工具预算、section 缓存与 search 结果缓存。 */
export class ToolState {
  private readonly budget: AnswerBudget;
  private readonly extras: ToolStateExtras | undefined;
  private readonly unlimited: boolean;
  private toolCalls = 0;
  private searchCalls = 0;
  private expandCalls = 0;
  private codegraphSearchCalls = 0;
  private codegraphReadCalls = 0;
  private codeGrepCalls = 0;
  private searchCacheHits = 0;
  private readonly sectionCache = new Map<string, string>();
  private readonly searchCache = new Map<string, string>();

  constructor(budget: AnswerBudget, extras?: ToolStateExtras, options: ToolStateOptions = {}) {
    this.budget = budget;
    this.extras = extras;
    this.unlimited = options.unlimited === true;
  }

  allowToolCall(): { ok: true } | { ok: false; reason: string } {
    if (!this.unlimited && this.toolCalls >= this.budget.maxToolCalls) {
      return { ok: false, reason: `tool call budget exceeded (${this.budget.maxToolCalls})` };
    }
    this.toolCalls += 1;
    return { ok: true };
  }

  allowSearch(): { ok: true } | { ok: false; reason: string } {
    const gate = this.allowToolCall();
    if (!gate.ok) return gate;
    if (!this.unlimited && this.searchCalls >= this.budget.maxSearchCalls) {
      return { ok: false, reason: `search budget exceeded (${this.budget.maxSearchCalls})` };
    }
    this.searchCalls += 1;
    return { ok: true };
  }

  allowExpand(): { ok: true } | { ok: false; reason: string } {
    const gate = this.allowToolCall();
    if (!gate.ok) return gate;
    if (!this.unlimited && this.expandCalls >= this.budget.maxExpandCalls) {
      return { ok: false, reason: `expand budget exceeded (${this.budget.maxExpandCalls})` };
    }
    this.expandCalls += 1;
    return { ok: true };
  }

  allowCodegraphSearch(): { ok: true } | { ok: false; reason: string } {
    const gate = this.allowToolCall();
    if (!gate.ok) return gate;
    const max = this.extras?.codegraphSearch;
    if (!this.unlimited && max !== undefined && this.codegraphSearchCalls >= max) {
      return { ok: false, reason: `codegraph_search budget exceeded (${max})` };
    }
    this.codegraphSearchCalls += 1;
    return { ok: true };
  }

  allowCodegraphRead(): { ok: true } | { ok: false; reason: string } {
    const gate = this.allowToolCall();
    if (!gate.ok) return gate;
    const max = this.extras?.codegraphRead;
    if (!this.unlimited && max !== undefined && this.codegraphReadCalls >= max) {
      return { ok: false, reason: `codegraph_read budget exceeded (${max})` };
    }
    this.codegraphReadCalls += 1;
    return { ok: true };
  }

  allowCodeGrep(): { ok: true } | { ok: false; reason: string } {
    const gate = this.allowToolCall();
    if (!gate.ok) return gate;
    const max = this.extras?.codeGrep;
    if (!this.unlimited && max !== undefined && this.codeGrepCalls >= max) {
      return { ok: false, reason: `code_grep budget exceeded (${max})` };
    }
    this.codeGrepCalls += 1;
    return { ok: true };
  }

  cachedSection(uri: string, heading: string): string | undefined {
    return this.sectionCache.get(cacheKey(uri, heading));
  }

  cacheSection(uri: string, heading: string, text: string): void {
    this.sectionCache.set(cacheKey(uri, heading), text);
  }

  /** 命中返回缓存结果并记一次 hit；未命中返回 undefined。 */
  cachedSearch(query: string, topK: number): string | undefined {
    const key = searchCacheKey(query, topK);
    const cached = this.searchCache.get(key);
    if (cached === undefined) return undefined;
    this.searchCacheHits += 1;
    return cached;
  }

  cacheSearch(query: string, topK: number, result: string): void {
    this.searchCache.set(searchCacheKey(query, topK), result);
  }

  snapshot(): {
    toolCalls: number;
    searchCalls: number;
    expandCalls: number;
    searchCacheHits: number;
    codegraphSearchCalls?: number;
    codegraphReadCalls?: number;
    codeGrepCalls?: number;
  } {
    const base = {
      toolCalls: this.toolCalls,
      searchCalls: this.searchCalls,
      expandCalls: this.expandCalls,
      searchCacheHits: this.searchCacheHits,
    };
    if (this.extras === undefined) return base;
    return {
      ...base,
      codegraphSearchCalls: this.codegraphSearchCalls,
      codegraphReadCalls: this.codegraphReadCalls,
      codeGrepCalls: this.codeGrepCalls,
    };
  }
}

/** search 结果缓存 key：保留精确查询语义，只归一化 Unicode、首尾和连续空白，并包含 topK。 */
export function searchCacheKey(query: string, topK: number): string {
  return `${normalizeExactQuery(query)}\u0000${topK}`;
}

function cacheKey(uri: string, heading: string): string {
  return `${uri}\u0000${heading}`;
}
