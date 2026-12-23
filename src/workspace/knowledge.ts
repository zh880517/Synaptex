import { lstatSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { Gateway } from '../gateway.js';
import { IndexStore } from '../index/store.js';
import { fillVectors, type embedLocal } from '../kb/embedded-retrieval.js';
import { MarkdownClient, MARKDOWN_URL } from '../kb/markdown.js';
import { documentVersion } from '../kb/pointer.js';
import { parseSections } from '../kb/section.js';
import type { GatewayConfig, KbFileRef } from '../types.js';
import { matchesDocument, mayContainDocument, readKnowledgeConfig, type KnowledgeConfig } from './knowledge-config.js';
import { workspacePathKey } from './store.js';

const SOURCE = 'workspace';
interface Options {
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

  constructor(private readonly options: Options = {}) {}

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
    await entry.flush(verify);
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
    const entry = new WorkspaceIndex(root, config, this.options, () => {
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

  close(): void {
    this.closed = true;
    this.recent.clear();
    for (const entry of this.active.values()) entry.close();
    this.active.clear();
  }
}

class WorkspaceIndex {
  private readonly store: IndexStore;
  private readonly client: MarkdownClient;
  private readonly controller = new AbortController();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly changed = new Set<string>();
  private readonly reconcile: NodeJS.Timeout;
  private idle?: NodeJS.Timeout;
  private debounce?: NodeJS.Timeout;
  private retry?: NodeJS.Timeout;
  private running?: Promise<void>;
  private embedding = false;
  private scan = true;
  private verifyContents = true;

  constructor(
    private readonly root: string,
    readonly config: KnowledgeConfig,
    private readonly options: Options,
    private readonly release: () => void,
    private readonly refresh: () => Promise<void>,
  ) {
    this.client = new MarkdownClient({ id: SOURCE, baseUrl: MARKDOWN_URL, kbUri: root },
      relative => matchesDocument(config, relative), relative => mayContainDocument(config, relative));
    this.store = new IndexStore(path.join(root, '.synaptex', 'index.db'));
    this.touch();
    this.reconcile = setInterval(() => {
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
      sources: [{ id: SOURCE, project: SOURCE, scope: 'project', client: this.client }],
      defaultProject: SOURCE, config, sections: this.store,
    });
  }

  /** 仅返回索引中的当前文档，URI 从不转换为磁盘读取路径。 */
  document(uri: string, id?: string) {
    this.controller.signal.throwIfAborted();
    const prefix = 'markdown://' + SOURCE + '/';
    if (!uri.startsWith(prefix)) return;
    const row = this.store.getDocument(uri, SOURCE);
    if (!row || row.origin !== this.client.origin) return;
    const relative = decodeURIComponent(uri.slice(prefix.length));
    if (!matchesDocument(this.config, relative)) return;
    if (id && !this.store.getSections(uri, SOURCE, row.origin)?.some(section => section.sectionId === id)) return;
    return { path: relative, content: row.content };
  }

  close(): void {
    this.controller.abort();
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
          const relative = path.relative(this.root, file).split(path.sep).join('/');
          if (relative === '.synaptex' && event === 'rename') {
            this.scan = true;
          } else if (matchesDocument(this.config, relative)) {
            this.changed.add(relative);
          } else if (event === 'rename' && !name.startsWith('.') && mayContainDocument(this.config, relative)) {
            // 新目录、移除或原地替换的目录需要重新枚举和绑定监听。
            try {
              if (!this.watchers.has(file) && !lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) return;
            } catch { /* 读取失败交给清单校验，不在事件回调里抛错。 */ }
            for (const [watched, previous] of this.watchers) {
              if (watched !== file && !watched.startsWith(file + path.sep)) continue;
              previous.close();
              this.watchers.delete(watched);
            }
            this.scan = true;
            this.verifyContents = true;
          } else return;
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
    if (this.scan) return { state: 'pending' as const };
    return { state: 'ready' as const, ...this.store.counts() };
  }

  flush(verify = false): Promise<void> {
    if (verify) {
      this.scan = true;
      this.verifyContents = true;
    }
    this.running ??= this.drain().catch(error => {
      if (!this.controller.signal.aborted) {
        this.scan = true;
        this.schedule(2000);
      }
      throw error;
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async drain(): Promise<void> {
    const signal = this.controller.signal;
    while (this.scan || this.changed.size) {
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
        const files = await this.client.listFiles(signal, visit);
        for (const file of files) await this.update(file, verify);
        signal.throwIfAborted();
        this.store.deleteMissing(new Set(files.map(file => file.uri)), SOURCE);
        for (const [dir, watcher] of this.watchers) {
          if (dirs.has(dir)) continue;
          watcher.close();
          this.watchers.delete(dir);
        }
      } else {
        for (const relative of changed) {
          const file = await this.client.fileRef(relative);
          if (file) await this.update(file, true);
          else this.scan = true; // 只有完整清单可以决定删除。
        }
      }
    }
    this.fill();
  }

  private async update(file: KbFileRef, force: boolean): Promise<void> {
    const signal = this.controller.signal;
    signal.throwIfAborted();
    const old = this.store.getDocumentFingerprint(file.uri, SOURCE);
    if (!force && old?.origin === this.client.origin && old.modTime === file.modTime && old.size === file.size) return;
    const content = await this.client.readContent(file.uri, signal);
    signal.throwIfAborted();
    const hash = documentVersion(content);
    if (old?.origin === this.client.origin && old.contentHash === hash) {
      if (file.modTime !== old.modTime || file.size !== old.size) {
        this.store.touchDocumentMetadata(file, SOURCE, hash);
      }
      return;
    }
    this.store.syncMarkdownDocument(file.uri, hash, file.modTime, file.size, content,
      parseSections(file.uri, content), SOURCE, SOURCE, this.client.origin);
  }

  private fill(): void {
    const signal = this.controller.signal;
    if (this.embedding || this.retry || signal.aborted) return;
    this.embedding = true;
    const index = this.store.embedded;
    void fillVectors(index, SOURCE, this.client.origin, signal, this.options.embed)
      .then(() => {
        if (signal.aborted || !index.missing(SOURCE, this.client.origin, 1).length) return;
        this.retry = setTimeout(() => {
          this.retry = undefined;
          this.fill();
        }, this.options.retryMs ?? 30_000).unref();
      })
      .catch(error => { if (!signal.aborted) this.warn(error); })
      .finally(() => { this.embedding = false; });
  }
}
