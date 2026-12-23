import { DEFAULT_EMBEDDING, resolveSources, validateEmbedding } from '../config.js';
import type { IndexStore } from '../index/store.js';
import { embedBatch, vectorIdentity } from '../kb/embeddings.js';
import { fillVectors } from '../kb/embedded-retrieval.js';
import { MARKDOWN_URL } from '../kb/markdown.js';
import { sourceOrigin } from '../kb/pointer.js';
import type { AppConfig, EmbeddingConfig } from '../types.js';
import type { WorkspaceKnowledge } from '../workspace/knowledge.js';
import { SettingsError, toSettingsError } from './errors.js';
import type { SettingsService } from './service.js';

function invalid(message: string): never {
  throw new SettingsError(message, { code: 'EINVALID' });
}

function draft(body: Record<string, unknown>, current: EmbeddingConfig) {
  if (Object.keys(body).some(k => !['provider', 'baseUrl', 'model'].includes(k))
      || !['ollama', 'openai'].includes(String(body.provider))
      || typeof body.model !== 'string' || typeof body.baseUrl !== 'string') invalid('请提供向量接口、地址及模型名。');
  try {
    return validateEmbedding({ ...current, ...body });
  } catch (error) { throw toSettingsError(error); }
}

async function detect(config: EmbeddingConfig) {
  const start = Date.now();
  try {
    const rows = await embedBatch(config, ['Synaptex', '向量检测'], AbortSignal.timeout(30_000), true);
    return { dimensions: rows[0]!.length, latencyMs: Date.now() - start };
  } catch (error) {
    const detail = error instanceof Error && error.message.startsWith('向量') ? error.message : '请检查本机服务、地址和模型名';
    invalid('向量检测失败，' + detail + '。');
  }
}

function scopes(config: AppConfig) {
  return resolveSources(config).filter(s => s.enabled && s.baseUrl === MARKDOWN_URL)
    .map(s => ({ sourceId: s.id, origin: sourceOrigin(s) }));
}

export function createEmbeddingSettings(
  settings: Pick<SettingsService<unknown>, 'config' | 'snapshot' | 'apply'>,
  documents: WorkspaceKnowledge, readStore: () => IndexStore | undefined, log: (message: string) => void,
) {
  const current = () => settings.config().embedding ?? DEFAULT_EMBEDDING;
  let previous: EmbeddingConfig | undefined;
  let controller: AbortController | undefined;
  let retry: NodeJS.Timeout | undefined;
  const stop = () => { controller?.abort(); clearTimeout(retry); };

  // 共享库与工作区分开补齐。只读已索引、仍启用且目录指纹匹配的本地数据。
  function publish(config: AppConfig) {
    const next = config.embedding ?? DEFAULT_EMBEDDING;
    if (previous && previous.mode === next.mode && vectorIdentity(previous) === vectorIdentity(next)) return;
    stop();
    previous = next;
    documents.configureEmbedding(next);
    fillShared(next);
  }

  function fillShared(next: EmbeddingConfig) {
    const index = readStore()?.embedded;
    if (!index) return;
    try { index.configure(next); }
    catch {
      index.pause();
      previous = undefined;
      log('[embedding] 共享库切换向量失败，已暂停向量检索。请检查磁盘后重试。');
      return;
    }
    if (next.mode === 'fulltext') return;
    controller = new AbortController();
    const signal = controller.signal;
    const fill = async () => {
      try {
        for (const { sourceId, origin } of scopes(settings.config())) {
          if (signal.aborted) return;
          await fillVectors(index, sourceId, origin, signal);
        }
        if (!signal.aborted && scopes(settings.config()).some(s => index.missing(s.sourceId, s.origin, 1).length)) {
          retry = setTimeout(fill, 30_000).unref();
        }
      } catch { if (!signal.aborted) log('[embedding] 共享库向量补齐失败，请检查索引。'); }
    };
    void fill();
  }

  return {
    publish, close: stop,
    retryVectors() {
      if (current().mode !== 'hybrid') return;
      stop();
      retry = setTimeout(() => fillShared(current()), 30_000).unref();
    },
    view() {
      const index = readStore()?.embedded;
      const shared = index ? scopes(settings.config()).map(({ sourceId, origin }) => ({
        sourceId, workspace: '', ...index.coverage(sourceId, origin),
      })) : [];
      return {
        digest: settings.snapshot().digest, config: current(),
        coverage: [...shared, ...documents.coverage()],
        lastRequest: [index?.lastRequest, documents.lastRequest()].filter(item => !!item)
          .sort((a, b) => b.at - a.at)[0],
        paused: index?.embedding.mode === 'fulltext' && current().mode === 'hybrid',
      };
    },
    test: (body: Record<string, unknown>) => detect(draft(body, current())),
    async save({ expectedDigest, ...body }: Record<string, unknown>) {
      if (typeof expectedDigest !== 'string' || !expectedDigest) invalid('缺少配置版本，请刷新设置。');
      const old = current();
      let embedding: EmbeddingConfig;
      if ('mode' in body && Object.keys(body).length === 1) {
        if (body.mode !== 'fulltext' && body.mode !== 'hybrid') invalid('请选择有效的检索方式。');
        embedding = { ...old, mode: body.mode };
      } else if (body.rebuild === true && Object.keys(body).length === 1) {
        if (old.mode === 'fulltext') invalid('请先启用混合检索。');
        embedding = { ...old, revision: old.revision + 1, dimensions: (await detect(old)).dimensions };
      } else {
        const candidate = draft(body, old);
        embedding = { ...candidate, dimensions: (await detect(candidate)).dimensions };
      }
      const result = await settings.apply({ sections: { embedding }, expectedDigest }, { reason: 'embedding' });
      if (result.noop && !previous) publish(settings.config());
      return { ...result, rebuilding: vectorIdentity(embedding) !== vectorIdentity(old) };
    },
  };
}
