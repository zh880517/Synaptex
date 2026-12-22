import { createHash } from 'node:crypto';
import type { KbSection, KbSourceConfig, SearchContext, SectionStore } from '../types.js';

const PARSER_VERSION = 'sections-v2';

export function documentVersion(content: string): string {
  return PARSER_VERSION + ':' + createHash('sha256').update(content, 'utf8').digest('hex');
}

export function currentVersion(hash: string): boolean {
  return hash.startsWith(PARSER_VERSION + ':');
}

export function sourceOrigin(source: Pick<KbSourceConfig, 'baseUrl' | 'kbUri'>): string {
  return digest([PARSER_VERSION, source.baseUrl.replace(/\/+$/, ''), source.kbUri]);
}

function digest(parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url');
}

export function sectionId(source: string, origin: string, version: string, ord: number): string {
  return digest([source, origin, version]) + '.' + ord;
}

// Tools and citations already carry a heading string. Keep the display title separate on the wire.
export function pointer(hit: { heading: string; sectionId?: string }): string {
  return hit.sectionId ? hit.heading + ' ⟦' + hit.sectionId + '⟧' : hit.heading;
}

export function matches(store: SectionStore, uri: string, heading: string, id?: string): KbSection[] {
  const rows = store.getSections(uri) ?? [];
  if (id !== undefined) return rows.filter(s => s.sectionId === id && s.heading === heading);
  return rows.filter(s => s.heading === heading || pointer(s) === heading);
}

export function lookup(store: SectionStore, uri: string, heading: string): KbSection | undefined {
  const found = matches(store, uri, heading);
  return found.length === 1 ? { ...found[0]!, heading } : undefined;
}

// Online reads live only for one answer, including follow-up searches by the agent.
type Evidence = Map<string, KbSection[]>;
const requests = new WeakMap<SearchContext, Evidence>();

export function requestContext(context?: SearchContext): SearchContext {
  const request = { ...context };
  requests.set(request, new Map());
  return request;
}

export function scopedSections(
  store: SectionStore | undefined,
  sources: readonly { id: string; origin?: string }[],
  context?: SearchContext,
) {
  const online = (context && requests.get(context)) ?? new Map<string, KbSection[]>();
  const key = (id: string, uri: string) => JSON.stringify([id, uri]);
  return {
    isOnline(uri: string, sourceId: string) {
      return online.has(key(sourceId, uri));
    },
    remember(uri: string, sourceId: string, content: string, sections: KbSection[]) {
      const source = sources.find(s => s.id === sourceId);
      if (!source) return;
      const version = documentVersion(content);
      online.set(key(sourceId, uri), sections.map((section, ord) => ({
        ...section, sourceId, sectionId: sectionId(sourceId, source.origin ?? '', version, ord),
      })));
    },
    getSections(uri: string, sourceId?: string) {
      const rows = sources.flatMap(source => sourceId && sourceId !== source.id
        ? [] : online.get(key(source.id, uri)) ?? store?.getSections(uri, source.id, source.origin) ?? []);
      return rows.length ? rows : null;
    },
  };
}
