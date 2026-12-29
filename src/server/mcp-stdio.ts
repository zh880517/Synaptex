/** Agent 启动的 stdio 代理。只有共享服务打开索引、监听文档并运行回答模型。 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { dataDir } from '../config.js';
import { Projects, projectForDirectory } from '../integration/agents.js';
import { createProjectMcpServer } from '../mcp.js';
import { configureProject, type ProjectConfigureRequest } from '../workspace/project-configure.js';
import { packageVersion } from '../package-version.js';
import { localService } from '../service/instance-lock.js';
import { isLoopbackHost } from '../service/endpoint.js';
import { WorkspaceConfigStore } from '../workspace/config-store.js';

const target = process.argv[2] ?? dataDir();
const managed = target.startsWith('http://') ? new URL(target) : undefined;
if (managed ? !isLoopbackHost(managed.hostname) || managed.origin !== target : !path.isAbsolute(target)) {
  throw new Error('请使用本机服务地址或绝对数据目录。');
}
const workspaceConfig = managed || !existsSync(path.join(target, 'workspace-config.json')) ? undefined
  : new WorkspaceConfigStore(path.join(target, 'workspace-config.json'), {
      legacyProjectsFile: path.join(target, 'projects.json'),
      legacyMappingsFile: path.join(target, 'workspaces.json'),
      legacyGrantsDir: path.join(target, 'workspace-grants'),
    });
const projects = managed ? undefined : new Projects(target, undefined, undefined, workspaceConfig);
const cwd = process.cwd();
const lifetime = new AbortController();

// Windows 服务以独立身份运行，不能在 Agent 账户下另起一个使用其私有目录的进程。
async function managedProjects(origin: string) {
  const deadline = Date.now() + 30_000;
  let requested = false;
  let failed = false;
  for (;;) {
    let response;
    try {
      response = await fetch(origin + '/api/projects', {
        redirect: 'error', signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(3000)]),
      });
    } catch (err) {
      if (lifetime.signal.aborted || process.platform !== 'win32' || failed || Date.now() > deadline
        || (err as { cause?: NodeJS.ErrnoException }).cause?.code !== 'ECONNREFUSED') throw err;
      if (!requested) {
        const sc = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'sc.exe');
        const child = spawn(sc, ['start', 'Synaptex'], { windowsHide: true, stdio: 'ignore' });
        child.once('error', () => { failed = true; });
        child.once('exit', code => { failed = code !== 0 && code !== 1056; });
        requested = true;
      }
      await delay(200, undefined, { signal: lifetime.signal });
      continue;
    }
    if (!response.ok) throw new Error('读取登记列表失败。');
    return (await response.json() as { projects: unknown }).projects;
  }
}

async function resolveProject() {
  try {
    const list = projects ? projects.list() : await managedProjects(target);
    const project = projectForDirectory(list, cwd);
    if (project && 'redirectedFrom' in project) {
      process.stderr.write(`[synaptex] 工作区目录已重定向，请改用新路径：${project.path}\n`);
    }
    return project;
  } catch {
    throw new Error('无法读取工作区登记，请检查 Synaptex 服务是否运行、启动权限及项目目录。');
  }
}

async function serviceUrl(): Promise<string> {
  if (managed) return managed.origin;
  const deadline = Date.now() + 30_000;
  let launched = false;
  let failed = false;
  do {
    const service = localService(target);
    if (service?.url) return service.url;
    if (!service && !launched) {
      // 多个客户端同时冷启动时，由服务已有的单实例锁决定谁监听。
      const child = spawn(process.execPath, [fileURLToPath(new URL('./main.js', import.meta.url))], {
        cwd: fileURLToPath(new URL('../../../', import.meta.url)),
        env: { ...process.env, SYNAPTEX_HOME: target },
        windowsHide: true, detached: true, stdio: 'ignore',
      });
      child.once('error', () => { failed = true; });
      child.once('exit', () => { failed = true; });
      child.unref();
      launched = true;
    }
    if (failed && !service) break;
    await delay(100, undefined, { signal: lifetime.signal });
  } while (Date.now() < deadline);
  throw new Error('后台未就绪');
}

let starting: Promise<string> | undefined;
let binding: Awaited<ReturnType<typeof resolveProject>>;
async function projectManagement(input: ProjectConfigureRequest): Promise<unknown> {
  const current = await resolveProject();
  binding ??= current;
  if (!binding || !current || current.id !== binding.id || current.path !== binding.path) {
    throw new Error('工作区登记已变化，请从项目目录重新启动客户端。');
  }
  const operation = input.operation ?? input.action ?? 'state';
  if (managed && operation.startsWith('redirect')) {
    const response = await fetch(target + '/api/projects/' + operation, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-synaptex-request': '1', origin: target },
      body: JSON.stringify({ ...input, id: current.id }),
      signal: lifetime.signal,
    });
    const body = await response.text();
    if (!response.ok) throw new Error(body.slice(0, 300) || '项目管理操作失败');
    return body ? JSON.parse(body) as Record<string, unknown> : {};
  }
  if (operation.startsWith('redirect')) {
    if (!projects) throw new Error('项目登记不可用');
    return await projects.action(operation, { ...input, id: current.id }, 'http://127.0.0.1');
  }
  return configureProject(current.path, input, {
    details: () => ({
      project: { id: current.id, path: current.path, currentPath: current.currentPath, aliases: current.aliases ?? [], name: current.name },
      mcp: { bound: true, tools: ['synaptex_answer', 'synaptex_project_configure'] },
    }),
  });
}
const server = createProjectMcpServer(async (input, signal, chat) => {
  const current = await resolveProject();
  binding ??= current;
  if (!binding) throw new Error('启动目录不在已登记的工作区内。请在服务台添加工作区，从项目目录重新启动客户端。');
  if (current?.id !== binding.id || current.path !== binding.path) {
    throw new Error('工作区登记已变化，请从项目目录重新启动客户端。');
  }
  const client = new Client({ name: 'synaptex-stdio', version: packageVersion() });
  const abort = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(300_000)]);
  try {
    // 每次调用重新读取实际端口，服务重启后不复用旧地址，也不重放失败的提问。
    const origin = await (starting ??= serviceUrl().finally(() => { starting = undefined; }));
    const transport = new StreamableHTTPClientTransport(new URL('/mcp/' + binding.id, origin), {
      requestInit: { redirect: 'error' },
      fetch: (url, init) => fetch(url, {
        ...init, signal: init?.signal ? AbortSignal.any([init.signal, abort]) : abort,
      }),
    });
    await client.connect(transport, { signal: abort });
    const result = await client.callTool({
      name: 'synaptex_answer', arguments: { ...input, workspace: input.workspace ?? binding.path },
      ...(chat && { _meta: chat }),
    }, CallToolResultSchema, { signal: abort, timeout: 300_000 });
    return CallToolResultSchema.parse(result);
  } catch {
    throw new Error('无法调用本机 Synaptex 服务，请检查服务状态、端口和工作区登记后重试。');
  } finally {
    await client.close();
  }
}, projectManagement, projectManagement);

function close() {
  lifetime.abort();
  void server.close();
}
process.stdin.once('end', close);
process.once('SIGINT', close);
process.once('SIGTERM', close);
await server.connect(new StdioServerTransport());
