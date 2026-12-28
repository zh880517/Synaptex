import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { serializeConfig, writeConfigAtomic } from '../settings/config-store.js';
import type { DocumentSource } from './knowledge-config.js';
import { workspacePathKey } from './store.js';
import type { WorkspaceConfigStore } from './config-store.js';

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// 服务端只记本机授权摘要，不从服务设置还原知识库范围。授权随目录、来源 ID 和过滤规则绑定。
export class SourceGrants {
  constructor(private readonly dataDir?: string, private readonly config?: WorkspaceConfigStore) {}

  private file(root: string) {
    if (!this.dataDir) throw new Error('当前服务未启用外部目录授权');
    return path.join(this.dataDir, 'workspace-grants', hash(workspacePathKey(root)) + '.json');
  }

  private key(root: string, source: DocumentSource) {
    return hash([workspacePathKey(root), source.id, workspacePathKey(source.root), source.include, source.exclude, source.sync ?? 'watch']);
  }

  private read(root: string): string[] {
    if (this.config) return this.config.read().grants[workspacePathKey(root)] ?? [];
    if (!this.dataDir) return [];
    const file = this.file(root);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return [];
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192 || path.relative(file, realpathSync.native(file))) {
      throw new Error('本机目录授权文件无效');
    }
    const grants: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(grants) || !grants.every(item => typeof item === 'string')) throw new Error('目录授权无效');
    return grants;
  }

  allowed(root: string, source: DocumentSource) {
    return !path.isAbsolute(source.root) || this.read(root).includes(this.key(root, source));
  }

  // 只能新授予在本机服务台确认的那个目录，不能顺带批准配置里的其他来源。
  update(root: string, sources: DocumentSource[], selected?: DocumentSource) {
    const granted = this.read(root);
    const next = sources.filter(item => path.isAbsolute(item.root)
      && (item === selected || granted.includes(this.key(root, item)))).map(item => this.key(root, item));
    if (this.config) {
      const rootKey = workspacePathKey(root);
      this.config.update(document => ({ ...document, grants: { ...document.grants, [rootKey]: next } }));
      return;
    }
    if (granted.length || next.length) writeConfigAtomic(this.file(root), serializeConfig(next));
  }

  /** 目录重定向时复制授权摘要到新根路径，保留旧文件作为历史别名的恢复边界。 */
  redirect(previousRoot: string, nextRoot: string): void {
    if (!this.dataDir || workspacePathKey(previousRoot) === workspacePathKey(nextRoot)) return;
    const granted = this.read(previousRoot);
    if (this.config) {
      if (granted.length) {
        const previousKey = workspacePathKey(previousRoot);
        const nextKey = workspacePathKey(nextRoot);
        this.config.update(document => ({
          ...document,
          grants: { ...document.grants, [nextKey]: granted, [previousKey]: document.grants[previousKey] ?? granted },
        }));
      }
      return;
    }
    if (granted.length) writeConfigAtomic(this.file(nextRoot), serializeConfig(granted));
  }
}
