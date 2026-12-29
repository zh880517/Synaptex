import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { isVisiblePath, validateMarkdownRoot } from '../kb/markdown.js';
import { isStrictlyInside, digestOf, serializeConfig, writeConfigAtomic } from '../settings/config-store.js';
import { SettingsError } from '../settings/errors.js';
import type { WorkspaceKnowledge } from '../workspace/knowledge.js';
import { publicationRevision, readKnowledgeConfig, schema, documentSources, type DocumentSource } from '../workspace/knowledge-config.js';
import { ProjectGraph } from '../workspace/project-graph.js';
import { validateWorkspaceInput, workspacePathKey } from '../workspace/store.js';
import { pickFolder, type FolderPicker } from './folder-picker.js';
import { connectProjectAgent, mcpConnection, projectAgents } from './project-files.js';
import { WorkspaceConfigStore, type WorkspaceProjectConfig } from '../workspace/config-store.js';
import { SourceGrants } from '../workspace/source-grants.js';

const name = z.string().trim().max(80).refine(value => !/[\u0000-\u001f]/.test(value));
const project = z.object({
  id: z.string().uuid(),
  path: z.string().refine(root => !validateMarkdownRoot(root) && path.resolve(root) === root),
  /** 当前目录；`path` 保留为向后兼容的别名。 */
  currentPath: z.string().refine(root => !validateMarkdownRoot(root) && path.resolve(root) === root).optional(),
  /** 目录重命名前登记的旧绝对路径。 */
  aliases: z.array(z.string().refine(root => !validateMarkdownRoot(root) && path.resolve(root) === root)).default([]),
  name,
}).strict();
const registry = z.object({ version: z.literal(1), projects: z.array(project) }).strict();
type Project = z.infer<typeof project>;

function normalizeProject(value: unknown): Project {
  const parsed = project.parse(value);
  const currentPath = parsed.currentPath ?? parsed.path;
  return { ...parsed, path: currentPath, currentPath, aliases: [...new Set(parsed.aliases)] };
}

function parseProjects(value: unknown): Project[] {
  const parsed = registry.parse(value).projects.map(normalizeProject);
  const paths = parsed.flatMap(item => [item.path, ...item.aliases]).map(value => workspacePathKey(value));
  if (new Set(parsed.map(p => p.id)).size !== parsed.length || new Set(paths).size !== paths.length) throw new Error();
  return parsed;
}

/** 服务账户的私有数据目录可能不可读，系统服务模式由 /api/projects 提供同一份列表。 */
export function projectForDirectory(items: unknown, cwd: string): Project | undefined {
  const dir = realpathSync.native(cwd);
  if (path.relative(cwd, dir) || !lstatSync(dir).isDirectory()) return undefined;
  const item = parseProjects({ version: 1, projects: items })
    .filter(p => [p.path, ...p.aliases].some(candidate => !path.relative(candidate, dir) || isStrictlyInside(candidate, dir)))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (item) rootDirectory(item.path);
  if (!item) return undefined;
  const alias = item.aliases.find(candidate => !path.relative(candidate, dir) || isStrictlyInside(candidate, dir));
  return alias === undefined ? item : { ...item, redirectedFrom: alias } as Project;
}

function invalid(message: string): never {
  throw new SettingsError(message, { code: 'EINVALID' });
}

function rootDirectory(input: unknown): string {
  if (typeof input !== 'string') invalid('请填写本机项目绝对路径。');
  const unsafe = validateMarkdownRoot(input.trim());
  if (unsafe) invalid(unsafe);
  const result = validateWorkspaceInput(input);
  if (!result.ok) invalid('message' in result ? result.message : '工作区路径无效。');
  const root = realpathSync.native(result.path);
  if (path.relative(root, result.path) || lstatSync(result.path).isSymbolicLink()) invalid('请选择真实目录，不能经过符号链接。');
  return root;
}

function displayName(value: unknown, root: string) {
  const parsed = name.safeParse(value ?? '');
  if (!parsed.success) invalid('工作区名称最多 80 个字符，不能包含控制字符。');
  return parsed.data || path.basename(root).slice(0, 80);
}

function configurationDigest(root: string): string {
  try {
    return digestOf(JSON.stringify(readKnowledgeConfig(root) ?? null));
  } catch {
    invalid('目标工作区的 .synaptex/config.json 无法读取，请先修复配置。');
  }
}

function knowledge(root: string, documents?: WorkspaceKnowledge) {
  const config = readKnowledgeConfig(root);
  const include = config?.version === 1 ? config.include : [];
  const sources = config?.version === 2 ? config.sources.map(source => {
    const authorized = documents?.grants.allowed(root, source) ?? false;
    const dir = path.resolve(root, source.root);
    let available = false;
    if (authorized) {
      try { available = lstatSync(dir).isDirectory() && !path.relative(dir, realpathSync.native(dir)); }
      catch { /* 目录暂时不可用时仍可从概览修改配置。 */ }
    }
    return { ...source, external: path.isAbsolute(source.root), authorized, available };
  }) : undefined;
  const first = include[0];
  const folder = sources ? null : !first ? '' : include.length !== 1 ? null : first === '**/*.md' ? '.'
    : /^[^*?]+\/\*\*\/\*\.md$/.test(first) ? first.slice(0, -8) : null;
  return {
    folder, include, sources, exclude: config?.version === 1 ? config.exclude : [], digest: digestOf(JSON.stringify(config ?? null)),
    index: config && !sources?.some(source => !source.available) ? documents?.status(root, config) : undefined,
  };
}

function setFolder(root: string, raw: unknown, digest: unknown) {
  let current;
  try { current = knowledge(root); }
  catch { invalid('无法读取 .synaptex/config.json，请先检查配置。'); }
  if (current.digest !== digest) throw new SettingsError('索引配置已变化，请刷新后重试。', { code: 'ECONFLICT' });
  if (current.folder === null) invalid('请在 .synaptex/config.json 中编辑自定义范围。');
  const relative = documentFolder(root, raw);
  const include = [relative === '.' ? '**/*.md' : relative + '/**/*.md'];
  const text = serializeConfig({ version: 1, include, exclude: current.exclude });
  if (Buffer.byteLength(text) > 65536) invalid('索引配置过大。');
  writeConfigAtomic(path.join(root, '.synaptex', 'config.json'), text);
}

function documentFolder(root: string, raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) invalid('请选择已有目录。');
  const value = raw.trim().replaceAll('\\', '/');
  const relative = path.isAbsolute(value) ? path.relative(root, value).split(path.sep).join('/') || '.' : value;
  if (relative !== '.' && (!isVisiblePath(relative) || /[!*?{}\[\]()|]/.test(relative) || relative.length > 504
    || relative !== relative.trim())) invalid('请选择工作区内的普通文件夹。');
  rootDirectory(path.resolve(root, relative));
  return relative;
}

function updateSources(root: string, body: Record<string, unknown>, documents: WorkspaceKnowledge, selected?: string) {
  let config;
  try { config = readKnowledgeConfig(root); }
  catch { invalid('无法读取 .synaptex/config.json，请先检查配置。'); }
  if (digestOf(JSON.stringify(config ?? null)) !== body.digest) {
    throw new SettingsError('索引配置已变化，请刷新后重试。', { code: 'ECONFLICT' });
  }
  let sources = config ? documentSources(config) : [];
  const previous = sources.find(source => source.id === body.sourceId);
  if (body.sourceId !== undefined && !previous) invalid('未找到该文档来源。');
  let approved: DocumentSource | undefined;
  if (body.operation === 'revoke') {
    if (!previous || !path.isAbsolute(previous.root)) invalid('请选择外部来源。');
    documents.grants.update(root, sources.filter(source => source !== previous));
    documents.release(root);
    return;
  }
  if (body.operation === 'remove') {
    if (!previous || sources.length < 2) invalid('请至少保留一个来源。');
    sources = sources.filter(source => source !== previous);
  } else {
    if (!selected) invalid('请重新选择文件夹。');
    const dir = rootDirectory(selected);
    if (isStrictlyInside(dir, root)) invalid('不能把工作区的上级目录设为来源。');
    if (body.operation === 'authorize') {
      if (!previous || workspacePathKey(path.resolve(root, previous.root)) !== workspacePathKey(dir)) {
        invalid('所选文件夹与待授权来源不一致。');
      }
      approved = previous;
    } else {
      const internal = dir === root || isStrictlyInside(root, dir);
      const folder = internal ? documentFolder(root, dir) : dir;
      const base = path.basename(dir).replace(/[^a-z0-9_-]/gi, '').slice(0, 48).replace(/^[-_]+/, '') || 'docs';
      let id = base;
      for (let i = 2; sources.some(s => s.id.toLowerCase() === id.toLowerCase()); i++) id = base + '-' + i;
      let sync: DocumentSource['sync'];
      try { sync = publicationRevision(dir) ? 'publish' : undefined; }
      catch { invalid('请检查所选目录的 .synaptex-revision 发布标记。'); }
      approved = {
        ...(sync && { sync }),
        id: previous?.id ?? id, name: displayName(body.name, dir), root: folder,
        include: previous?.include ?? ['**/*.md'], exclude: previous?.exclude ?? [],
      };
      if (previous && config?.version === 1) {
        if (knowledge(root).folder === null) invalid('请在配置文件中编辑自定义范围。');
        approved.include = ['**/*.md'];
      }
      if (previous) sources[sources.indexOf(previous)] = approved;
      else sources.push(approved);
    }
  }
  const keys = sources.map(source => workspacePathKey(path.resolve(root, source.root)));
  if (new Set(keys).size !== keys.length) invalid('该目录已添加。');
  const parsed = schema.safeParse({ version: 2, sources });
  if (!parsed.success) invalid('文档来源配置无效，请检查路径和来源数量。');
  const text = serializeConfig(parsed.data);
  if (Buffer.byteLength(text) > 65536) invalid('索引配置过大。');
  if (body.operation !== 'authorize') writeConfigAtomic(path.join(root, '.synaptex', 'config.json'), text);
  documents.grants.update(root, sources, approved);
}

export function buildMcpIntegrationView(url: string, root: string, dir: string) {
  const connection = mcpConnection(url, dir);
  return {
    server: { name: 'synaptex', transport: 'stdio', ...connection,
      ...(connection.stdio.args[0] === 'mcp' && { url: '' }),
      tools: ['synaptex_answer', 'synaptex_project_configure'] },
    manual: { prompt: '只在当前项目配置 synaptex（stdio），使用 ' + JSON.stringify(connection.stdio)
      + '。保留其他服务器，不修改用户级配置。从项目目录启动，自动识别 workspace。优先复用已有上下文，用户要求查库或缺少项目知识时再用 synaptex_answer 提问。'
      + '传入 query，可选用 source 指定工作区文档来源 ID，由 DSH 返回答案。' },
    agents: projectAgents(root, connection),
  };
}

/** 工作区配置从集中式文件读取，写操作在同一事件循环内完成。 */
export class Projects {
  private readonly file: string;
  private readonly dataDir: string;
  private readonly workspaceConfig?: WorkspaceConfigStore;
  private readonly grants: SourceGrants;
  private picking = false;
  private selection?: {
    id: unknown; token: string; path: string; expires: number;
    manual?: { operation: string; sourceId?: string; digest: string; external: boolean };
  };
  private redirectSelection?: { id: string; path: string; token: string; digest: string; configDigest: string; expires: number };

  constructor(
    dir: string,
    private readonly graph = new ProjectGraph(),
    private readonly picker: FolderPicker = pickFolder,
    workspaceConfig?: WorkspaceConfigStore,
  ) {
    this.dataDir = dir;
    this.workspaceConfig = workspaceConfig;
    this.file = workspaceConfig?.file ?? path.join(dir, 'projects.json');
    this.grants = new SourceGrants(dir, workspaceConfig);
  }

  private configStore(): WorkspaceConfigStore | undefined {
    if (this.workspaceConfig) return this.workspaceConfig;
    const file = path.join(this.dataDir, 'workspace-config.json');
    if (!existsSync(file)) return undefined;
    return new WorkspaceConfigStore(file, {
      legacyProjectsFile: path.join(this.dataDir, 'projects.json'),
      legacyMappingsFile: path.join(this.dataDir, 'workspaces.json'),
      legacyGrantsDir: path.join(this.dataDir, 'workspace-grants'),
    });
  }

  list(): Project[] {
    const config = this.configStore();
    if (config) {
      try {
        return parseProjects({ version: 1, projects: config.read().projects });
      } catch {
        throw new SettingsError('工作区列表无法读取，请检查 workspace-config.json。', { code: 'EUNAVAILABLE' });
      }
    }
    const stat = lstatSync(this.file, { throwIfNoEntry: false });
    if (!stat) return [];
    try {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error();
      return parseProjects(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      throw new SettingsError('工作区列表无法读取，请检查 workspace-config.json。', { code: 'EUNAVAILABLE' });
    }
  }

  private save(projects: Project[]) {
    const normalized = projects.map(item => ({
      ...item, currentPath: item.path, aliases: item.aliases ?? [],
    }));
    const config = this.configStore();
    if (config) {
      config.update(document => ({ ...document, projects: normalized as WorkspaceProjectConfig[] }));
      return;
    }
    writeConfigAtomic(this.file, serializeConfig({ version: 1, projects: normalized }));
  }

  find(id: unknown): Project {
    const item = this.list().find(entry => entry.id === id);
    if (!item) invalid('工作区未注册，请刷新工作区列表。');
    rootDirectory(item.path);
    return item;
  }

  private findRegistered(id: unknown): Project {
    const item = this.list().find(entry => entry.id === id);
    if (!item) invalid('工作区未注册，请刷新工作区列表。');
    return item;
  }

  private selectSource(id: unknown, root: string, dir: string, manual?: {
    operation: string; sourceId?: string; digest: string;
  }) {
    if (isStrictlyInside(dir, root)) invalid('不能把工作区的上级目录设为来源。');
    const external = !!path.relative(root, dir) && !isStrictlyInside(root, dir);
    const folder = external ? dir : documentFolder(root, dir);
    const published = !!lstatSync(path.join(dir, '.synaptex-revision'), { throwIfNoEntry: false });
    const token = randomUUID();
    this.selection = { id, path: dir, token, expires: Date.now() + 5 * 60_000,
      manual: manual && { ...manual, external } };
    return { path: folder, token, external, published };
  }

  // 手动输入只准备一次选择，不修改项目或授权。相对路径限工作区内，外部目录必须明确输入绝对路径。
  prepareFolder(body: Record<string, unknown>) {
    const { id, operation, sourceId, digest } = body;
    const root = this.find(id).path;
    if (typeof body.path !== 'string' || !body.path.trim()) invalid('请输入文档目录。');
    if (typeof operation !== 'string' || !['folder', 'add', 'replace', 'authorize'].includes(operation)) {
      invalid('请选择有效的来源操作。');
    }
    const raw = body.path.trim().replace(/^"([^"]+)"$/, '$1');
    if (raw.split(/[\\/]/).includes('..')) invalid('请使用工作区内的相对路径或外部目录的完整绝对路径。');
    const relative = raw.replace(/[\\/]+$/, '').replace(/^\.[\\/]/, '');
    const dir = path.isAbsolute(raw) ? rootDirectory(raw) : path.resolve(root, documentFolder(root, relative));
    let docs;
    try { docs = knowledge(root); }
    catch { invalid('无法读取 .synaptex/config.json，请先检查配置。'); }
    if (typeof digest !== 'string' || docs.digest !== digest) {
      throw new SettingsError('索引配置已变化，请刷新后重试。', { code: 'ECONFLICT' });
    }
    const matches = (folder: string) => !path.relative(path.resolve(root, folder), dir);
    const previous = docs.sources?.find(s => s.id === sourceId);
    if ((operation === 'add' && sourceId !== undefined)
      || (operation === 'folder' && (docs.folder === null || sourceId !== (docs.folder ? 'workspace' : undefined)))
      || (operation === 'replace' && !previous)) invalid('请选择有效的文档来源。');
    if (operation === 'authorize' && (!previous?.external || !matches(previous.root))) invalid('所选文件夹与待授权来源不一致。');
    if ((operation === 'add' || operation === 'replace') && ((docs.folder && matches(docs.folder))
      || docs.sources?.some(s => s.id !== sourceId && matches(s.root)))) invalid('该目录已添加。');
    return this.selectSource(id, root, dir, { operation, sourceId: typeof sourceId === 'string' ? sourceId : undefined, digest });
  }

  async chooseFolder(id: unknown, signal: AbortSignal, source = false) {
    const root = id === undefined ? undefined : this.find(id).path;
    if (this.picking) throw new SettingsError('文件夹选择器已打开，请先完成选择。', { code: 'ECONFLICT' });
    this.picking = true;
    try {
      const selected = await this.picker(root, signal);
      if (!selected) return { path: null };
      if (root && source) return this.selectSource(id, root, rootDirectory(selected));
      return { path: root ? documentFolder(root, selected) : rootDirectory(selected) };
    } finally {
      this.picking = false;
    }
  }

  async action(action: string, body: Record<string, unknown>, origin: string, documents?: WorkspaceKnowledge) {
    if (action === 'add') {
      const root = rootDirectory(body.path);
      const projects = this.list();
      if (projects.some(p => workspacePathKey(p.path) === workspacePathKey(root))) invalid('该目录已添加，请从列表切换。');
      const item = { id: randomUUID(), path: root, currentPath: root, aliases: [], name: displayName(body.name, root) };
      this.save([...projects, item]);
      return item;
    }
    if (action === 'rename' || action === 'remove') {
      const projects = this.list();
      const item = projects.find(p => p.id === body.id);
      if (!item) invalid('工作区未注册。');
      if (action === 'rename') item.name = displayName(body.name, item.path);
      if (action === 'remove') {
        (documents?.grants ?? this.grants).update(item.path, []);
        documents?.release(item.path);
      }
      this.save(action === 'remove' ? projects.filter(p => p !== item) : projects);
      return item;
    }
    if (action === 'redirect-preview') {
      const item = this.findRegistered(body.id);
      const next = rootDirectory(body.path);
      if (workspacePathKey(next) === workspacePathKey(item.path)) invalid('新目录与当前目录相同。');
      const projects = this.list();
      if (projects.some(p => p.id !== item.id && [p.path, ...p.aliases].some(value => workspacePathKey(value) === workspacePathKey(next)))) {
        invalid('新目录已被其他工作区占用。');
      }
      const token = randomUUID();
      // 摘要覆盖整个注册表，任何并发增删改都会要求重新预览。
      const digest = digestOf(JSON.stringify(projects));
      const configDigest = configurationDigest(next);
      this.redirectSelection = { id: item.id, path: next, token, digest, configDigest, expires: Date.now() + 5 * 60_000 };
      return { id: item.id, previousPath: item.path, path: next, aliases: item.aliases, token, digest, configDigest, expires: this.redirectSelection.expires };
    }
    if (action === 'redirect-confirm') {
      const item = this.findRegistered(body.id);
      const pending = this.redirectSelection;
      if (!pending || pending.id !== item.id || pending.token !== body.token || pending.expires <= Date.now()) {
        invalid('目录重定向未确认或已过期，请重新预览。');
      }
      const projects = this.list();
      const configDigest = configurationDigest(pending.path);
      if (pending.path !== rootDirectory(body.path) || pending.digest !== body.digest
        || pending.configDigest !== body.configDigest || pending.configDigest !== configDigest
        || pending.digest !== digestOf(JSON.stringify(projects))) {
        throw new SettingsError('目录或注册表已变化，请重新预览。', { code: 'ECONFLICT' });
      }
      return { ok: true, id: item.id, previousPath: item.path, path: pending.path, token: pending.token };
    }
    if (action === 'redirect') {
      const item = this.findRegistered(body.id);
      const pending = this.redirectSelection;
      if (!pending || pending.id !== item.id || pending.token !== body.token || pending.expires <= Date.now()) {
        invalid('目录重定向未确认或已过期，请重新预览。');
      }
      const target = rootDirectory(body.path);
      const projects = this.list();
      const digest = digestOf(JSON.stringify(projects));
      const configDigest = configurationDigest(target);
      if (pending.path !== target || pending.digest !== body.digest || digest !== pending.digest
        || pending.configDigest !== body.configDigest || pending.configDigest !== configDigest) {
        throw new SettingsError('目录或注册表已变化，请重新预览。', { code: 'ECONFLICT' });
      }
      if (projects.some(p => p.id !== item.id && [p.path, ...p.aliases].some(value => workspacePathKey(value) === workspacePathKey(target)))) {
        invalid('新目录已被其他工作区占用。');
      }
      const old = item.path;
      item.path = target;
      item.currentPath = target;
      item.aliases = [...new Set([...(item.aliases ?? []), old])];
      (documents?.grants ?? this.grants).redirect(old, target);
      this.save(projects);
      this.redirectSelection = undefined;
      return { ...item, redirectedFrom: old, redirect: { previousPath: old, path: target } };
    }
    const item = this.find(body.id);
    const root = item.path;
    const url = origin + '/mcp/' + item.id;
    if (action === 'graph-status') return this.graph.status(root);
    if (action === 'graph') return this.graph.enable(root);
    if (action === 'connect') {
      if (typeof body.agent !== 'string') invalid('请选择接入工具。');
      try { connectProjectAgent(root, mcpConnection(url, path.dirname(this.file)), body.agent, body.migrate === true); }
      catch (error) { invalid(error instanceof Error ? error.message : '写入失败，请检查项目配置。'); }
    } else if (action === 'folder' || action === 'source' || action === 'sync') {
      if (!documents) throw new SettingsError('工作区索引服务不可用。', { code: 'EUNAVAILABLE' });
      if (action === 'source') {
        const chosen = this.selection;
        const valid = chosen && chosen.id === item.id && chosen.token === body.token && chosen.expires > Date.now();
        if (valid) {
          this.selection = undefined;
          const scope = chosen.manual;
          if (scope && (scope.operation !== body.operation || scope.sourceId !== body.sourceId
            || scope.digest !== body.digest || (scope.external && body.confirmedPath !== chosen.path))) {
            invalid('目录或操作未确认，请重新选择。');
          }
        }
        updateSources(root, body, documents, valid ? chosen.path : undefined);
      }
      if (action === 'folder') setFolder(root, body.folder, body.digest);
      try {
        const pending = action === 'source' && knowledge(root, documents).sources?.some(source => !source.authorized);
        if (pending) documents.release(root);
        else await documents.synchronize(root);
      } catch {
        const prefix = action !== 'sync' ? '本地配置已保存，' : '';
        throw new SettingsError(prefix + '索引同步失败，请检查文档格式、来源授权和目录权限后重试。', { code: 'EUNAVAILABLE' });
      }
    } else if (action !== 'status') invalid('未知工作区操作。');
    let docs;
    try { docs = knowledge(root, documents); }
    catch { docs = { error: '无法读取 .synaptex/config.json，请检查格式和目录权限。' }; }
    // 大项目的 CLI 检查较慢。页面独立请求，已有 API 调用方仍可一次获取完整概览。
    return { project: item, docs, integration: buildMcpIntegrationView(url, root, path.dirname(this.file)),
      graph: body.deferGraph === true ? undefined : await this.graph.status(root) };
  }
}
