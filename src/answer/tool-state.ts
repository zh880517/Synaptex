import type { AnswerBudget } from '../types.js';

/** 单次 answer 请求内的工具预算与 section 缓存。 */
export class ToolState {
  private readonly budget: AnswerBudget;
  private toolCalls = 0;
  private searchCalls = 0;
  private expandCalls = 0;
  private readonly sectionCache = new Map<string, string>();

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

  snapshot(): { toolCalls: number; searchCalls: number; expandCalls: number } {
    return { toolCalls: this.toolCalls, searchCalls: this.searchCalls, expandCalls: this.expandCalls };
  }
}

function cacheKey(uri: string, heading: string): string {
  return `${uri}\u0000${heading}`;
}
