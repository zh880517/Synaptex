import { lstatSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { DEFAULT_EMBEDDING } from '../config.js';
import type { EmbeddingConfig } from '../types.js';
import { Gateway } from '../gateway.js';
import { IndexStore } from '../index/store.js';
import { fillVectors, type embedLocal } from '../kb/embedded-retrieval.js';
import { MarkdownClient, MARKDOWN_URL } from '../kb/markdown.js';
import { documentVersion } from '../kb/pointer.js';
import { markdownTitle, parseSections } from '../kb/section.js';
import type { GatewayConfig, KbFileRef } from '../types.js';
import { SourceGrants } from './source-grants.js';
import { publicationRevision, documentSources, type DocumentSource, matchesDocument, mayContainDocument, readKnowledgeConfig, type KnowledgeConfig } from './knowledge-config.js';
import { workspacePathKey } from './store.js';
import type { WorkspaceConfigStore } from './config-store.js';

const SOURCE = 'workspace';
type Mount = DocumentSource & { directory: string; client: MarkdownClient };
interface Options {
  dataDir?: string;
  workspaceConfig?: WorkspaceConfigStore;
  log?: (message: string) => void;
  embed?: typeof embedLocal;
  idleMs?: number;
  retryMs?: number;
  reconcileMs?: number;
}

/** 一个服务共享一份。仅显式传入的根目录能激活，不向上查找配置。 */
export class WorkspaceKnowledge {
  private readonly active = new Map<string, WorkspaceIndex>();
  private readonly recent = new Map<string, string>();
  private closed = false;
  private embeddingConfig: EmbeddingConfig = DEFAULT_EMBEDDING;

  configureEmbedding(config: EmbeddingConfig) {
    this.embeddingConfig = config;
    for (const [key, entry] of this.active) {
      try { entry.configureEmbedding(config); }
      catch {
        entry.close();
        this.active.delete(key);
        this.options.log?.('[workspace] 向量索引切换失败，下次检索时重试。');
      }
    }
  }

  lastRequest() {
    return [...this.active.values()].map(entry => entry.lastRequest).filter(item => !!item)
      .sort((a, b) => b.at - a.at)[0];
  }

  coverage() {
    return [...this.active.values()].flatMap(entry => entry.coverage());
  }

  readonly grants: SourceGrants;

  constructor(private readonly options: Options = {}) {
    this.grants = new SourceGrants(options.dataDir, options.workspaceConfig);
  }

  async resolve(root: string, config: GatewayConfig): Promise<Gateway | undefined> {
    return (await this.open(root))?.gateway(config);
  }

  /** 只记录本次服务进程见过的工作区。列出目录不创建或打开索引。 */
  workspaces(): string[] {
    const roots: string[] = [];
    for (const root of this.recent.values()) {
      try {
        if (readKnowledgeConfig(root)) roots.push(root);
      } catch { /* 已离线或无效的工作区不可选择。 */ }
    }
    return roots.reverse();
  }

  async document(root: string, uri: string, sectionId?: string) {
    return (await this.open(root))?.document(uri, sectionId);
  }

  /** 只列出当前授权且已同步到工作区索引的文档。 */
  async documents(root: string) {
    return (await this.open(root))?.documents() ?? [];
  }

  /** 显式同步重新核对清单和正文，沿用检索时的共享连接与监听器。 */
  async synchronize(root: string) {
    const entry = await this.open(root, true);
    if (!entry) throw new Error('工作区未配置文档目录');
    return entry.status();
  }

  /** 概览只查看已激活的当前范围，不因打开页面创建索引。 */
  status(root: string, config: KnowledgeConfig) {
    const entry = this.active.get(workspacePathKey(root));
    return entry && JSON.stringify(entry.config) === JSON.stringify(config) ? entry.status() : undefined;
  }

  private async open(root: string, verify = false) {
    const entry = this.select(root);
    if (!entry) return;
    entry.touch();
    await entry.flush(verify, true);
    if (this.active.get(workspacePathKey(root)) !== entry) throw new Error('工作区索引已切换');
    const key = workspacePathKey(root);
    this.recent.delete(key);
    this.recent.set(key, root);
    if (this.recent.size > 50) this.recent.delete(this.recent.keys().next().value!);
    return entry;
  }

  private select(root: string): WorkspaceIndex | undefined {
    if (this.closed) throw new Error('工作区服务已关闭');
    const key = workspacePathKey(root);
    const previous = this.active.get(key);
    const release = () => {
      this.active.delete(key);
      previous?.close();
    };
    let config: KnowledgeConfig | undefined;
    try {
      config = readKnowledgeConfig(root);
      if (config?.version === 2) {
        const seen = new Set<string>();
        for (const source of config.sources) {
          if (!this.grants.allowed(root, source)) throw new Error('请在工作区概览授权目录：' + source.name);
          const dir = path.resolve(root, source.root);
          const key = workspacePathKey(dir);
          if (seen.has(key)) throw new Error('知识来源目录重复');
          seen.add(key);
          if (!lstatSync(dir).isDirectory() || path.relative(dir, realpathSync.native(dir))) {
            throw new Error('知识目录无效或经过链接：' + source.name);
          }
        }
      }
    } catch (error) {
      release();
      throw error;
    }
    if (!config) {
      release();
      return;
    }
    if (previous && JSON.stringify(previous.config) === JSON.stringify(config)) return previous;
    release();
    const entry = new WorkspaceIndex(root, config, this.embeddingConfig, this.options, () => {
      if (this.active.get(key) !== entry) return;
      this.active.delete(key);
      entry.close();
    }, async () => {
      if (this.active.get(key) !== entry) return;
      // 配置变更时切换范围，旧请求不能借用新连接。
      await this.select(root)?.flush();
    });
    this.active.set(key, entry);
    return entry;
  }

  release(root: string): void {
    const key = workspacePathKey(root);
    this.active.get(key)?.close();
    this.active.delete(key);
    this.recent.delete(key);
  }

  close(): void {
    this.closed = true;
    this.recent.clear();
    for (const entry of this.active.values()) entry.close();
    this.active.clear();
  }
}

class WorkspaceIndex {
  private readonly store: IndexStore;
  private readonly mounts: Mount[];
  private readonly controller = new AbortController();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly changed = new Map<Mount, Set<string>>();
  private readonly reconcile?: NodeJS.Timeout;
  private readonly publications: Map<string, string>;
  private readonly pending = new Map<Mount, string>();
  private idle?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  private retry?: NodeJS.Timeout;
  private running?: Promise<void>;
  private lastSyncedAt?: string;
  private embedding = false;
  private scan = true;
  private verifyContents = true;
  // 每次 resolve 都创建 Gateway。无变更的定时核对沿用同一快照。
  private documentRevision?: AbortController;

  private invalidateAnswers() {
    this.documentRevision?.abort();
    this.documentRevision = undefined;
  }

  constructor(
    private readonly root: string,
    readonly config: KnowledgeConfig,
    embeddingConfig: EmbeddingConfig,
    private readonly options: Options,
    private readonly release: () => void,
    private readonly refresh: () => Promise<void>,
  ) {
    this.mounts = documentSources(config).map(source => {
      const directory = path.resolve(root, source.root);
      const client = new MarkdownClient({ id: source.id, baseUrl: MARKDOWN_URL, kbUri: directory },
        relative => matchesDocument(source, relative), relative => mayContainDocument(source, relative));
      return { ...source, directory, client };
    });
    this.store = new IndexStore(path.join(root, '.synaptex', 'index.db'));
    try {
      this.store.embedded.configure(embeddingConfig);
      this.publications = this.store.workspacePublications(this.mounts.filter(m => m.sync === 'publish').map(m => m.id));
    } catch (error) {
      this.store.close();
      throw error;
    }
    this.touch();
    if (this.mounts.some(m => m.sync !== 'publish')) this.reconcile = setInterval(() => {
      this.scan = true;
      this.schedule();
    }, options.reconcileMs ?? 120_000).unref();
  }

  touch(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(this.release, this.options.idleMs ?? 30 * 60_000).unref();
  }

  gateway(config: GatewayConfig): Gateway {
    this.controller.signal.throwIfAborted();
    return new Gateway({
      sources: this.mounts.map(({ id, client }) => ({ id, project: SOURCE, scope: 'project', client })),
      requireDsh: this.mounts.some(m => m.sync === 'publish'),
      documentRevision: (this.documentRevision ??= new AbortController()).signal,
      defaultProject: SOURCE, config, sections: this.store, poolWorkspaceSources: true,
    });
  }

  /** 仅返回索引中的当前文档，URI 从不转换为磁盘读取路径。 */
  document(uri: string, id?: string) {
    this.controller.signal.throwIfAborted();
    const source = this.mounts.find(item => uri.startsWith('markdown://' + item.id + '/'));
    if (!source) return;
    const row = this.store.getDocument(uri, source.id);
    if (!row || row.origin !== source.client.origin) return;
    const relative = decodeURIComponent(uri.slice(('markdown://' + source.id + '/').length));
    if (!matchesDocument(source, relative)) return;
    if (id && !this.store.getSections(uri, source.id, row.origin)?.some(item => item.sectionId === id)) return;
    return { path: this.config.version === 1 ? relative : source.id + '/' + relative, content: row.content };
  }

  /** 返回当前索引内仍属于已配置来源的文档摘要，不直接暴露磁盘路径。 */
  documents() {
    return this.mounts.flatMap(source => this.store.listDocumentUris(source.id).flatMap(uri => {
      const row = this.store.getDocument(uri, source.id);
      if (!row || row.origin !== source.client.origin) return [];
      const sections = this.store.getSections(uri, source.id, row.origin) ?? [];
      return [{
        uri,
        source: source.id,
        title: markdownTitle(row.content) ?? sections[0]?.heading ?? uri,
        sections: sections.length,
        path: this.config.version === 1
          ? decodeURIComponent(uri.slice(('markdown://' + source.id + '/').length))
          : source.id + '/' + decodeURIComponent(uri.slice(('markdown://' + source.id + '/').length)),
      }];
    }));
  }

  close(): void {
    this.controller.abort();
    this.invalidateAnswers();
    clearInterval(this.reconcile);
    clearTimeout(this.debounce);
    clearTimeout(this.idle);
    clearTimeout(this.retry);
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.store.close();
  }

  private schedule(delay = 180): void {
    if (this.controller.signal.aborted || this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      void this.refresh().catch(error => this.warn(error));
    }, delay).unref();
  }

  private warn(error: unknown): void {
    this.options.log?.('[workspace] 文档同步失败：' + String(error));
  }

  // 在 readdir 前逐目录注册。无需递归监听依赖、隐藏目录或未选中的代码树。
  private listen(dir: string): void {
    if (this.watchers.has(dir)) return;
    try {
      const handle = watch(dir, { persistent: false }, (event, name) => {
        if (this.controller.signal.aborted) return;
        if (!name) {
          this.scan = true;
        } else if (dir === path.join(this.root, '.synaptex')) {
          if (name.toLowerCase() !== 'config.json') return;
        } else {
          const file = path.join(dir, name);
          let relevant = false;
          for (const mount of this.mounts) {
            if (mount.sync === 'publish') continue;
            const relative = path.relative(mount.directory, file).split(path.sep).join('/');
            if (relative === '.synaptex' && event === 'rename') {
              this.scan = true;
            } else if (matchesDocument(mount, relative)) {
              const changes = this.changed.get(mount) ?? new Set<string>();
              changes.add(relative);
              this.changed.set(mount, changes);
            } else if (event === 'rename' && mayContainDocument(mount, relative)) {
              try {
                if (!this.watchers.has(file) && !lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) continue;
              } catch { /* 清单校验负责上报读取错误。 */ }
              for (const [watched, previous] of this.watchers) {
                if (watched !== file && !watched.startsWith(file + path.sep)) continue;
                previous.close();
                this.watchers.delete(watched);
              }
              this.scan = true;
              this.verifyContents = true;
            } else continue;
            relevant = true;
          }
          if (!relevant) return;
        }
        this.schedule();
      });
      handle.on('error', error => {
        handle.close();
        if (this.watchers.get(dir) !== handle) return;
        this.watchers.delete(dir);
        this.warn(error);
        this.scan = true;
        this.schedule();
      });
      this.watchers.set(dir, handle);
    } catch (error) {
      // 监听资源耗尽时继续靠定期清单校验，下轮重试注册。
      this.warn(error);
    }
  }

  status() {
    this.controller.signal.throwIfAborted();
    if (this.running) return { state: 'indexing' as const };
    if (this.scan || this.mounts.some(mount => {
      if (mount.sync !== 'publish') return false;
      const revision = publicationRevision(mount.directory);
      return !revision || this.publications.get(mount.id) !== this.stamp(mount, revision);
    })) return { state: 'pending' as const };
    return { state: 'ready' as const, lastSyncedAt: this.lastSyncedAt, ...this.store.counts(),
      ...(this.config.version === 2 && { bySource: this.store.countsBySource() }) };
  }

  private stamp(mount: Mount, revision: string) {
    return JSON.stringify([mount.client.origin, mount.include, mount.exclude, revision]);
  }

  flush(verify = false, onAccess = false): Promise<void> {
    if (onAccess) {
      for (const mount of this.mounts) {
        if (mount.sync !== 'publish') continue;
        const revision = publicationRevision(mount.directory);
        if (!revision) throw new Error('缺少 .synaptex-revision 发布标记');
        const stamp = this.stamp(mount, revision);
        if (verify || this.publications.get(mount.id) !== stamp) this.pending.set(mount, stamp);
      }
    }
    if (verify) {
      this.invalidateAnswers();
      this.scan = true;
      this.verifyContents = true;
    }
    this.running ??= this.drain().catch(error => {
      if (!this.controller.signal.aborted) {
        this.scan = true;
        this.pending.clear();
        if (this.reconcile) this.schedule(2000);
      }
      throw error;
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async drain(): Promise<void> {
    const signal = this.controller.signal;
    const syncing = this.scan || this.changed.size > 0 || this.pending.size > 0;
    while (this.scan || this.changed.size || this.pending.size) {
      // 仅发布信号和手动同步能触发这类目录的读取。普通目录的事件不会扫描它们。
      for (const [mount, stamp] of this.pending) {
        this.invalidateAnswers();
        this.publications.delete(mount.id);
        this.store.markWorkspacePublication(mount.id, '');
        await this.syncDirectory(mount, true);
        signal.throwIfAborted();
        const revision = publicationRevision(mount.directory);
        if (!revision || this.stamp(mount, revision) !== stamp) throw new Error('同步期间成稿批次发生变化，请重试');
        this.store.markWorkspacePublication(mount.id, stamp);
        this.publications.set(mount.id, stamp);
        this.pending.delete(mount);
      }
      signal.throwIfAborted();
      const changed = [...this.changed];
      this.changed.clear();
      if (this.scan) {
        this.scan = false;
        const dirs = new Set<string>();
        const visit = (dir: string) => {
          signal.throwIfAborted();
          dirs.add(dir);
          this.listen(dir);
        };
        visit(path.join(this.root, '.synaptex'));
        const verify = this.verifyContents || changed.length > 0;
        this.verifyContents = false;
        for (const mount of this.mounts) {
          if (mount.sync !== 'publish') await this.syncDirectory(mount, verify, visit);
        }
        if (this.store.deleteSourcesNotIn(this.mounts.map(mount => mount.id))) this.invalidateAnswers();
        for (const [dir, watcher] of this.watchers) {
          if (dirs.has(dir)) continue;
          watcher.close();
          this.watchers.delete(dir);
        }
      } else {
        for (const [mount, paths] of changed) for (const relative of paths) {
          const file = await mount.client.fileRef(relative);
          if (file) await this.update(mount, file, true);
          else this.scan = true; // 只有完整清单可以决定删除。
        }
      }
    }
    if (syncing) this.lastSyncedAt = new Date().toISOString();
    this.fill();
  }

  private async syncDirectory(mount: Mount, verify: boolean, visit?: (directory: string) => void) {
    const signal = this.controller.signal;
    const files = await mount.client.listFiles(signal, visit);
    for (const file of files) await this.update(mount, file, verify);
    signal.throwIfAborted();
    if (this.store.deleteMissing(new Set(files.map(file => file.uri)), mount.id)) this.invalidateAnswers();
  }

  private async update({ id, client }: Mount, file: KbFileRef, force: boolean): Promise<void> {
    const signal = this.controller.signal;
    signal.throwIfAborted();
    const old = this.store.getDocumentFingerprint(file.uri, id);
    if (!force && old?.origin === client.origin && old.modTime === file.modTime && old.size === file.size) return;
    const content = await client.readContent(file.uri, signal);
    signal.throwIfAborted();
    const hash = documentVersion(content);
    if (old?.origin === client.origin && old.contentHash === hash) {
      if (file.modTime !== old.modTime || file.size !== old.size) {
        this.store.touchDocumentMetadata(file, id, hash);
      }
      return;
    }
    this.store.syncMarkdownDocument(file.uri, hash, file.modTime, file.size, content,
      parseSections(file.uri, content), id, SOURCE, client.origin);
    this.invalidateAnswers();
  }

  get lastRequest() { return this.store.embedded.lastRequest; }

  coverage() {
    return this.mounts.map(({ id, client }) => ({
      workspace: this.root, sourceId: id, ...this.store.embedded.coverage(id, client.origin),
    }));
  }

  configureEmbedding(config: EmbeddingConfig) {
    this.invalidateAnswers();
    this.store.embedded.configure(config);
    clearTimeout(this.retry);
    this.retry = undefined;
    this.fill();
  }

  private fill(): void {
    const config = this.store.embedded.embedding;
    if (config.mode === 'fulltext') return;
    const signal = this.controller.signal;
    if (this.embedding || this.retry || signal.aborted) return;
    this.embedding = true;
    const index = this.store.embedded;
    void (async () => {
      for (const { id, client } of this.mounts) {
        if (config !== index.embedding) return;
        await fillVectors(index, id, client.origin, signal, this.options.embed);
      }
    })()
      .then(() => {
        if (signal.aborted || config !== index.embedding || !this.mounts.some(({ id, client }) => index.missing(id, client.origin, 1).length)) return;
        this.retry = setTimeout(() => {
          this.retry = undefined;
          this.fill();
        }, this.options.retryMs ?? 30_000).unref();
      })
      .catch(error => { if (!signal.aborted) this.warn(error); })
      .finally(() => {
        this.embedding = false;
        if (!signal.aborted && config !== index.embedding) this.fill();
      });
  }
}
