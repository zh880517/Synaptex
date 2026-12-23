import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { isVisiblePath, validateMarkdownRoot } from '../kb/markdown.js';
import { digestOf, serializeConfig, writeConfigAtomic } from '../settings/config-store.js';
import { SettingsError } from '../settings/errors.js';
import type { WorkspaceKnowledge } from '../workspace/knowledge.js';
import { readKnowledgeConfig } from '../workspace/knowledge-config.js';
import { ProjectGraph } from '../workspace/project-graph.js';
import { validateWorkspaceInput, workspacePathKey } from '../workspace/store.js';
import { pickFolder, type FolderPicker } from './folder-picker.js';
import { connectProjectAgent, projectAgents } from './project-files.js';

const name = z.string().trim().max(80).refine(value => !/[\u0000-\u001f]/.test(value));
const project = z.object({
  id: z.string().uuid(),
  path: z.string().refine(root => !validateMarkdownRoot(root) && path.resolve(root) === root),
  name,
}).strict();
const registry = z.object({ version: z.literal(1), projects: z.array(project) }).strict();
type Project = z.infer<typeof project>;

function invalid(message: string): never {
  throw new SettingsError(message, { code: 'EINVALID' });
}

function rootDirectory(input: unknown): string {
  if (typeof input !== 'string') invalid('请填写本机项目绝对路径。');
  const unsafe = validateMarkdownRoot(input.trim());
  if (unsafe) invalid(unsafe);
  const result = validateWorkspaceInput(input);
  if (!result.ok) invalid(result.message);
  const root = realpathSync.native(result.path);
  if (path.relative(root, result.path) || lstatSync(result.path).isSymbolicLink()) invalid('请选择真实目录，不能经过符号链接。');
  return root;
}

function displayName(value: unknown, root: string) {
  const parsed = name.safeParse(value ?? '');
  if (!parsed.success) invalid('工作区名称最多 80 个字符，不能包含控制字符。');
  return parsed.data || path.basename(root).slice(0, 80);
}

function knowledge(root: string, documents?: WorkspaceKnowledge) {
  const config = readKnowledgeConfig(root);
  const include = config?.include ?? [];
  const first = include[0];
  const folder = !first ? '' : include.length !== 1 ? null : first === '**/*.md' ? '.'
    : /^[^*?]+\/\*\*\/\*\.md$/.test(first) ? first.slice(0, -8) : null;
  return {
    folder, include, exclude: config?.exclude ?? [], digest: digestOf(JSON.stringify(config ?? null)),
    index: config ? documents?.status(root, config) : undefined,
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

export function buildMcpIntegrationView(url: string, root: string) {
  return {
    server: { name: 'synaptex', transport: 'streamable-http', url, tools: ['synaptex_answer'] },
    manual: { prompt: '只在当前项目配置 synaptex（streamable-http），地址 ' + url
      + '。保留其他服务器，不修改用户级配置。验证 synaptex_answer，仅需传 query，workspace 已由地址绑定。' },
    agents: projectAgents(root, url),
  };
}

/** 注册表独立于旧知识源映射。每次从服务数据目录读，写操作在同一事件循环内完成。 */
export class Projects {
  private readonly file: string;
  private picking = false;

  constructor(dir: string, private readonly graph = new ProjectGraph(), private readonly picker: FolderPicker = pickFolder) {
    this.file = path.join(dir, 'projects.json');
  }

  list(): Project[] {
    const stat = lstatSync(this.file, { throwIfNoEntry: false });
    if (!stat) return [];
    try {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error();
      const { projects } = registry.parse(JSON.parse(readFileSync(this.file, 'utf8')));
      if (new Set(projects.map(p => p.id)).size !== projects.length
        || new Set(projects.map(p => workspacePathKey(p.path))).size !== projects.length) throw new Error();
      return projects;
    } catch {
      throw new SettingsError('工作区列表无法读取，请检查 projects.json。', { code: 'EUNAVAILABLE' });
    }
  }

  private save(projects: Project[]) {
    writeConfigAtomic(this.file, serializeConfig({ version: 1, projects }));
  }

  find(id: unknown): Project {
    const item = this.list().find(entry => entry.id === id);
    if (!item) invalid('工作区未注册，请刷新工作区列表。');
    rootDirectory(item.path);
    return item;
  }

  async chooseFolder(id: unknown, signal: AbortSignal) {
    const root = id === undefined ? undefined : this.find(id).path;
    if (this.picking) throw new SettingsError('文件夹选择器已打开，请先完成选择。', { code: 'ECONFLICT' });
    this.picking = true;
    try {
      const selected = await this.picker(root, signal);
      if (!selected) return { path: null };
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
      const item = { id: randomUUID(), path: root, name: displayName(body.name, root) };
      this.save([...projects, item]);
      return item;
    }
    if (action === 'rename' || action === 'remove') {
      const projects = this.list();
      const item = projects.find(p => p.id === body.id);
      if (!item) invalid('工作区未注册。');
      if (action === 'rename') item.name = displayName(body.name, item.path);
      this.save(action === 'remove' ? projects.filter(p => p !== item) : projects);
      return item;
    }
    const item = this.find(body.id);
    const root = item.path;
    const url = origin + '/mcp/' + item.id;
    if (action === 'graph') return this.graph.enable(root);
    if (action === 'connect') {
      if (typeof body.agent !== 'string') invalid('请选择接入工具。');
      try { connectProjectAgent(root, url, body.agent); }
      catch (error) { invalid(error instanceof Error ? error.message : '写入失败，请检查项目配置。'); }
    } else if (action === 'folder' || action === 'sync') {
      if (!documents) throw new SettingsError('工作区索引服务不可用。', { code: 'EUNAVAILABLE' });
      if (action === 'folder') setFolder(root, body.folder, body.digest);
      try {
        await documents.synchronize(root);
      } catch {
        const prefix = action === 'folder' ? '本地配置已保存，' : '';
        throw new SettingsError(prefix + '索引同步失败，请检查文档格式和目录权限后重试。', { code: 'EUNAVAILABLE' });
      }
    } else if (action !== 'status') invalid('未知工作区操作。');
    let docs;
    try { docs = knowledge(root, documents); }
    catch { docs = { error: '无法读取 .synaptex/config.json，请检查格式和目录权限。' }; }
    return { project: item, docs, integration: buildMcpIntegrationView(url, root), graph: await this.graph.status(root) };
  }
}
