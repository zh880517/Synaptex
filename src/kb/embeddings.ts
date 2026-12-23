import { DEFAULT_EMBEDDING } from '../config.js';
import type { EmbeddingConfig } from '../types.js';

export function vectorIdentity({ provider, baseUrl, model, dimensions, revision }: EmbeddingConfig): string {
  return JSON.stringify([provider, baseUrl, model, dimensions, revision]);
}

export async function embedBatch(config: EmbeddingConfig, input: string[], signal: AbortSignal, detect = false) {
  const ollama = config.provider === 'ollama';
  const response = await fetch(config.baseUrl + (ollama ? '/api/embed' : '/embeddings'), {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.model, input, ...(ollama ? { truncate: false } : { encoding_format: 'float' }) }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('向量服务返回 HTTP ' + response.status);
  }
  const data = await response.json() as { embeddings?: unknown; data?: unknown };
  let rows = data?.embeddings;
  if (!ollama && Array.isArray(data?.data)) {
    // 服务可并行处理各项，以 index 为准，拒绝重复或缺失的行。
    rows = data.data.sort((a, b) => a.index - b.index)
      .map((item, index) => item.index === index ? item.embedding : undefined);
  } else if (!ollama) rows = undefined;
  if (!Array.isArray(rows) || rows.length !== input.length) throw new Error('向量返回条数异常');
  const dimensions = detect ? rows[0]?.length : config.dimensions;
  return rows.map((row: unknown) => {
    if (!Array.isArray(row) || row.length !== dimensions || !row.length || row.length > 16384 || !row.every(Number.isFinite)) {
      throw new Error('向量格式异常，请重新检测维度');
    }
    const norm = Math.hypot(...row);
    if (!Number.isFinite(norm) || norm === 0) throw new Error('向量长度异常');
    return Float32Array.from(row, x => x / norm);
  });
}

export function embedLocal(input: string[], signal: AbortSignal): Promise<Float32Array[]> {
  return embedBatch(DEFAULT_EMBEDDING, input, signal);
}
