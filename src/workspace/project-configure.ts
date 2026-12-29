import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { digestOf, serializeConfig, writeConfigAtomic } from '../settings/config-store.js';
import { documentSources, readKnowledgeConfig, schema, type KnowledgeConfig } from './knowledge-config.js';
import { validateWorkspaceInput } from './store.js';

export type ProjectConfigureOperation =
  | 'state' | 'status' | 'read' | 'plan' | 'apply' | 'confirm'
  | 'redirect-preview' | 'redirect-confirm' | 'redirect';

export interface ProjectConfigureRequest {
  operation?: ProjectConfigureOperation;
  action?: ProjectConfigureOperation;
  config?: unknown;
  expectedDigest?: string;
  confirmation?: string;
  path?: string;
  token?: string;
  digest?: string;
  configDigest?: string;
}

export interface ProjectConfigureContext {
  /** 项目工具返回的登记、索引和 MCP 摘要。不得包含密钥。 */
  details?: () => Record<string, unknown>;
  /** 外部来源只有在现有服务授权命中时才允许由工具写入。 */
  sourceAuthorized?: (root: string, source: import('./knowledge-config.js').DocumentSource) => boolean;
}

interface PendingPlan {
  token: string;
  workspace: string;
  expectedDigest: string;
  config: KnowledgeConfig;
  configDigest: string;
  expiresAt: number;
}

const pending = new Map<string, PendingPlan>();
const PLAN_TTL_MS = 10 * 60 * 1000;

function workspaceConfigFile(root: string): string {
  const dir = path.join(root, '.synaptex');
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error('.synaptex 必须是普通目录');
  return path.join(dir, 'config.json');
}

function current(root: string): { exists: boolean; digest: string; config?: KnowledgeConfig } {
  const file = workspaceConfigFile(root);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return { exists: false, digest: digestOf('') };
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('config.json 必须是无链接的普通文件');
  const text = readFileSync(file, 'utf8');
  const config = readKnowledgeConfig(root);
  return { exists: true, digest: digestOf(text), ...(config === undefined ? {} : { config }) };
}

function cleanPending(now = Date.now()): void {
  for (const [key, value] of pending) if (value.expiresAt <= now) pending.delete(key);
}

function checkedRoot(root: string): string {
  const result = validateWorkspaceInput(root);
  if (!result.ok) throw new Error(`workspace 参数无效：${result.message}`);
  const info = lstatSync(result.path, { throwIfNoEntry: false });
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error('工作区必须是普通目录，不能使用链接');
  return result.path;
}

function parseConfig(value: unknown): KnowledgeConfig {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error('配置无效：' + (parsed.error.issues[0]?.path.join('.') || 'version/include/exclude'));
  }
  return parsed.data;
}

function assertSourceAuthorization(root: string, config: KnowledgeConfig, context?: ProjectConfigureContext): void {
  for (const source of documentSources(config)) {
    if (!path.isAbsolute(source.root)) continue;
    if (context?.sourceAuthorized?.(root, source) === true) continue;
    throw new Error(`外部知识目录“${source.name}”必须先在服务台完成授权，项目 MCP 不会仅凭路径授予权限`);
  }
}

function decorate(result: Record<string, unknown>, context?: ProjectConfigureContext): Record<string, unknown> {
  const details = context?.details?.();
  return details === undefined ? result : { ...result, ...details };
}

function summary(config: KnowledgeConfig): Record<string, unknown> {
  const sources = documentSources(config);
  return {
    version: config.version,
    sources: sources.map(source => ({ id: source.id, name: source.name, root: source.root, include: source.include, exclude: source.exclude, sync: source.sync ?? 'watch' })),
  };
}

function state(root: string): Record<string, unknown> {
  const value = current(root);
  return {
    status: 'current',
    exists: value.exists,
    digest: value.digest,
    ...(value.config === undefined ? {} : { config: summary(value.config) }),
  };
}

/** Execute the project-bound synaptex_project_configure protocol. */
export function configureProject(
  rootInput: string,
  request: ProjectConfigureRequest,
  context?: ProjectConfigureContext,
): Record<string, unknown> {
  const root = checkedRoot(rootInput);
  cleanPending();
  const operation = request.operation ?? request.action ?? 'state';
  if (operation === 'state' || operation === 'status' || operation === 'read') return decorate(state(root), context);
  if (operation.startsWith('redirect')) throw new Error('当前配置实现未装配目录重定向，请使用项目管理 MCP 操作');
  if (operation === 'plan') {
    const config = parseConfig(request.config);
    assertSourceAuthorization(root, config, context);
    const before = current(root);
    const text = serializeConfig(config);
    const configDigest = digestOf(text);
    const token = randomUUID();
    pending.set(token, { token, workspace: root, expectedDigest: before.digest, config, configDigest, expiresAt: Date.now() + PLAN_TTL_MS });
    return decorate({
      status: 'planned',
      confirmation: token,
      expectedDigest: before.digest,
      digest: configDigest,
      changes: { before: before.config === undefined ? null : summary(before.config), after: summary(config) },
    }, context);
  }
  if (operation !== 'apply' && operation !== 'confirm') throw new Error('operation 只支持 state、plan 或 apply');
  if (typeof request.confirmation !== 'string' || request.confirmation.length < 10) throw new Error('apply 需要 plan 返回的一次性 confirmation');
  const plan = pending.get(request.confirmation);
  pending.delete(request.confirmation);
  if (!plan || plan.workspace !== root || plan.expiresAt <= Date.now()) throw new Error('confirmation 无效或已过期，请重新 plan');
  const before = current(root);
  const expected = request.expectedDigest ?? plan.expectedDigest;
  if (expected !== before.digest || plan.expectedDigest !== before.digest) throw new Error('配置已变化，请重新读取并 plan');
  const text = serializeConfig(plan.config);
  if (digestOf(text) !== plan.configDigest) throw new Error('配置计划摘要无效，请重新 plan');
  // 授权可能在 plan 与 apply 之间被撤销，提交前必须再次核对外部来源。
  assertSourceAuthorization(root, plan.config, context);
  if (before.config !== undefined && digestOf(serializeConfig(before.config)) === plan.configDigest) {
    return decorate({ status: 'applied', idempotent: true, digest: before.digest, config: summary(before.config) }, context);
  }
  const dir = path.join(root, '.synaptex');
  const dirInfo = lstatSync(dir, { throwIfNoEntry: false });
  if (dirInfo && (!dirInfo.isDirectory() || dirInfo.isSymbolicLink())) throw new Error('.synaptex 必须是普通目录');
  if (!dirInfo) mkdirSync(dir, { recursive: false });
  const file = path.join(dir, 'config.json');
  writeConfigAtomic(file, text);
  const after = current(root);
  return decorate({ status: 'applied', idempotent: false, digest: after.digest, config: summary(plan.config) }, context);
}

