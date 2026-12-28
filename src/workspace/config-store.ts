import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { digestOf, serializeConfig, writeConfigAtomic } from '../settings/config-store.js';
import { workspacePathKey } from './store.js';

export const WORKSPACE_CONFIG_VERSION = 2 as const;

export interface WorkspaceProjectConfig {
  id: string;
  path: string;
  currentPath?: string;
  aliases?: string[];
  name: string;
}

export interface WorkspaceMappingConfig {
  path: string;
  group: string;
}

export interface WorkspaceConfigDocument {
  version: typeof WORKSPACE_CONFIG_VERSION;
  projects: WorkspaceProjectConfig[];
  mappings: WorkspaceMappingConfig[];
  grants: Record<string, string[]>;
}

export interface WorkspaceConfigStoreOptions {
  legacyProjectsFile?: string;
  legacyMappingsFile?: string;
  legacyGrantsDir?: string;
  platform?: NodeJS.Platform;
}

function grantFileName(root: string, platform: NodeJS.Platform): string {
  const key = workspacePathKey(root, platform);
  return createHash('sha256').update(JSON.stringify(key)).digest('hex') + '.json';
}

function emptyDocument(): WorkspaceConfigDocument {
  return { version: WORKSPACE_CONFIG_VERSION, projects: [], mappings: [], grants: {} };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readLegacyJson(file: string | undefined): unknown {
  if (!file) return undefined;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.nlink !== 1) return undefined;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; }
}

function normalizeProject(value: unknown): WorkspaceProjectConfig | undefined {
  if (!isObject(value) || typeof value.id !== 'string' || typeof value.path !== 'string' || typeof value.name !== 'string') return undefined;
  const aliases = Array.isArray(value.aliases) ? value.aliases.filter((item): item is string => typeof item === 'string') : [];
  const currentPath = typeof value.currentPath === 'string' ? value.currentPath : value.path;
  return { id: value.id, path: currentPath, currentPath, aliases, name: value.name };
}

function normalizeMapping(value: unknown, platform: NodeJS.Platform): WorkspaceMappingConfig | undefined {
  if (!isObject(value) || typeof value.path !== 'string' || typeof value.group !== 'string') return undefined;
  try { return { path: workspacePathKey(value.path, platform), group: value.group.trim() }; } catch { return undefined; }
}

function normalizeDocument(value: unknown, platform: NodeJS.Platform): WorkspaceConfigDocument | undefined {
  if (!isObject(value) || value.version !== WORKSPACE_CONFIG_VERSION
    || !Array.isArray(value.projects) || !Array.isArray(value.mappings) || !isObject(value.grants)) return undefined;
  const projects = value.projects.map(normalizeProject).filter((item): item is WorkspaceProjectConfig => item !== undefined);
  const mappings = value.mappings.map(item => normalizeMapping(item, platform)).filter((item): item is WorkspaceMappingConfig => item !== undefined);
  const grants: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(value.grants)) {
    if (Array.isArray(raw) && raw.every(item => typeof item === 'string')) grants[key] = [...raw];
  }
  return { version: WORKSPACE_CONFIG_VERSION, projects, mappings, grants };
}

/** 工作区服务端配置的唯一新事实源，兼容旧的 projects.json / workspaces.json / workspace-grants。 */
export class WorkspaceConfigStore {
  readonly file: string;
  private readonly options: Required<Pick<WorkspaceConfigStoreOptions, 'platform'>> & Omit<WorkspaceConfigStoreOptions, 'platform'>;

  constructor(file: string, options: WorkspaceConfigStoreOptions = {}) {
    this.file = file;
    this.options = { platform: options.platform ?? process.platform, ...options };
  }

  exists(): boolean {
    const stat = lstatSync(this.file, { throwIfNoEntry: false });
    return !!stat && stat.isFile() && stat.nlink === 1;
  }

  read(): WorkspaceConfigDocument {
    if (this.exists()) {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      const parsed = normalizeDocument(raw, this.options.platform);
      if (parsed) return parsed;
      // v1 workspaces.json 只包含映射，迁移时把它纳入统一文档。
      if (isObject(raw) && raw.version === 1 && Array.isArray(raw.workspaces)) {
        const document = this.readLegacy();
        document.mappings = raw.workspaces.map(item => normalizeMapping(item, this.options.platform))
          .filter((item): item is WorkspaceMappingConfig => item !== undefined);
        return document;
      }
      throw new Error('工作区配置格式无效');
    }
    return this.readLegacy();
  }

  /** 首次启动时把旧的分散文件合并进统一文件，旧文件保留作为人工恢复副本。 */
  migrate(): WorkspaceConfigDocument {
    const document = this.read();
    let canonical = false;
    if (this.exists()) {
      try { canonical = normalizeDocument(JSON.parse(readFileSync(this.file, 'utf8')), this.options.platform) !== undefined; }
      catch { canonical = false; }
    }
    if (!canonical) this.write(document);
    return document;
  }

  update(mutator: (document: WorkspaceConfigDocument) => WorkspaceConfigDocument): WorkspaceConfigDocument {
    const next = normalizeDocument(mutator(this.read()), this.options.platform);
    if (!next) throw new Error('工作区配置格式无效');
    this.write(next);
    return next;
  }

  digest(): string {
    return digestOf(serializeConfig(this.read()));
  }

  private write(document: WorkspaceConfigDocument): void {
    writeConfigAtomic(this.file, serializeConfig(document));
  }

  private readLegacy(): WorkspaceConfigDocument {
    const document = emptyDocument();
    const projects = readLegacyJson(this.options.legacyProjectsFile);
    if (isObject(projects) && Array.isArray(projects.projects)) {
      document.projects = projects.projects.map(normalizeProject).filter((item): item is WorkspaceProjectConfig => item !== undefined);
    }
    const mappingStat = this.options.legacyMappingsFile
      ? lstatSync(this.options.legacyMappingsFile, { throwIfNoEntry: false })
      : undefined;
    const mappings = readLegacyJson(this.options.legacyMappingsFile);
    if (mappingStat && (!isObject(mappings) || mappings.version !== 1 || !Array.isArray(mappings.workspaces))) {
      throw new Error('旧工作区映射格式无效');
    }
    if (isObject(mappings) && Array.isArray(mappings.workspaces)) {
      document.mappings = mappings.workspaces.map(item => normalizeMapping(item, this.options.platform))
        .filter((item): item is WorkspaceMappingConfig => item !== undefined);
    }
    const roots = [...document.projects.map(item => item.path), ...document.mappings.map(item => item.path)];
    if (this.options.legacyGrantsDir) {
      for (const root of new Set(roots.map(item => workspacePathKey(item, this.options.platform)))) {
        const file = path.join(this.options.legacyGrantsDir, grantFileName(root, this.options.platform));
        const grants = readLegacyJson(file);
        if (Array.isArray(grants) && grants.every(item => typeof item === 'string')) document.grants[root] = [...grants];
      }
    }
    return document;
  }
}
