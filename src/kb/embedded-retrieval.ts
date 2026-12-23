import type { EmbeddedIndex } from '../index/embedded.js';
import type { KbClient, KbSource, KbSourceConfig } from '../types.js';
import type { SourceOutcome } from './local-retrieval.js';
import { MarkdownClient, MARKDOWN_URL } from './markdown.js';
import { createOpenVikingClient } from './openviking.js';

export function createKbClient(source: KbSourceConfig): KbClient {
  return source.baseUrl === MARKDOWN_URL ? new MarkdownClient(source) : createOpenVikingClient(source);
}

// 固定模型与回环地址，不使用回答模型的配置或密钥。禁止跟随重定向发送本地正文。
export async function embedLocal(input: string[], signal: AbortSignal): Promise<Float32Array[]> {
  const response = await fetch('http://127.0.0.1:11434/api/embed', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'bge-m3', input, truncate: false }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Ollama HTTP ' + response.status);
  }
  const data = await response.json() as { embeddings?: unknown };
  if (!Array.isArray(data.embeddings) || data.embeddings.length !== input.length) {
    throw new Error('BGE-M3 返回条数异常');
  }
  return data.embeddings.map((row: unknown) => {
    if (!Array.isArray(row) || row.length !== 1024 || !row.every(Number.isFinite)) {
      throw new Error('BGE-M3 向量格式异常');
    }
    const norm = Math.hypot(...row);
    if (!Number.isFinite(norm) || norm === 0) throw new Error('BGE-M3 向量长度异常');
    return Float32Array.from(row, x => x / norm);
  });
}

export type IndexMode = 'hybrid' | 'fulltext';

/** 更新全文不依赖推理。每批单独保存，网络调用不占 SQLite 写事务。 */
export async function updateEmbedded(
  index: EmbeddedIndex, sourceId: string, origin: string,
): Promise<IndexMode> {
  index.sync(sourceId, origin);
  return fillVectors(index, sourceId, origin);
}

/** 工作区已在写入文档时同步全文。模型调用可随工作区释放取消。 */
export async function fillVectors(
  index: EmbeddedIndex, sourceId: string, origin: string,
  signal?: AbortSignal, embed = embedLocal,
): Promise<IndexMode> {
  for (;;) {
    signal?.throwIfAborted();
    const pending = index.missing(sourceId, origin, 8);
    if (!pending.length) return index.hasVectors(sourceId, origin) ? 'hybrid' : 'fulltext';
    let vectors: Float32Array[];
    try {
      const timeout = AbortSignal.timeout(30_000);
      vectors = await embed(pending.map(p => p.text), signal ? AbortSignal.any([signal, timeout]) : timeout);
    } catch {
      // 保留缺失标记，下次重建即使正文未变也会补向量。
      return 'fulltext';
    }
    signal?.throwIfAborted();
    index.save(pending.map((p, i) => ({ ...p, vector: vectors[i]! })));
  }
}

/** 同一请求内多个本地源共用一次查询向量。缺向量的源整库走全文，避免偏向已处理的文档。 */
export function localQuery(query: string, timeoutMs: number, workspace?: readonly KbSource[]) {
  let pending: Promise<Float32Array | undefined> | undefined;
  const scope = (source: KbSource) => ({ id: source.id, origin: source.origin ?? source.client.origin ?? '' });
  const search = async (index: EmbeddedIndex, sources: ReturnType<typeof scope>[]) => {
    const complete = () => !sources.some(s => index.missing(s.id, s.origin, 1).length);
    let vector: Float32Array | undefined;
    if (sources.some(s => index.hasVectors(s.id, s.origin)) && complete()) {
      pending ??= embedLocal([query], AbortSignal.timeout(Math.min(3000, Math.max(1, Math.floor(timeoutMs * 0.8)))))
        .then(rows => rows[0], () => undefined);
      vector = await pending;
      // 等待模型时可能正好有新文档入库。
      if (vector && !complete()) vector = undefined;
    }
    return { hits: index.searchSources(sources, query, vector), hybrid: !!vector };
  };
  let pooled: ReturnType<typeof search> | undefined;
  return async (source: KbSource, index: EmbeddedIndex | undefined, limit: number): Promise<SourceOutcome> => {
    if (!index) throw new Error('请先重建 Markdown 知识库索引');
    const result = workspace ? await (pooled ??= search(index, workspace.map(scope))) : await search(index, [scope(source)]);
    const hits = (workspace
      ? result.hits.filter(hit => hit.uri.startsWith('markdown://' + source.id + '/'))
      : result.hits).slice(0, limit);
    const scores = new Map<string, Map<string, number>>();
    for (const hit of hits) {
      const group = scores.get(hit.uri) ?? new Map<string, number>();
      group.set(hit.sectionId, hit.score);
      scores.set(hit.uri, group);
    }
    return {
      source, docs: [...scores.keys()].map(uri => ({ uri, score: 0 })),
      mode: result.hybrid ? 'hybrid' : 'fulltext',
      sectionScore(uri, section) {
        const fused = section.sectionId && scores.get(uri)?.get(section.sectionId);
        return typeof fused === 'number' ? { fused } : null;
      },
    };
  };
}
