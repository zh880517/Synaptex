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
import { WorkspaceConfigStore } from '../workspace/config-store.js';

const target = dataDir();
const workspaceConfig = !existsSync(path.join(target, 'workspace-config.json')) ? undefined
  : new WorkspaceConfigStore(path.join(target, 'workspace-config.json'), {
      legacyProjectsFile: path.join(target, 'projects.json'),
      legacyMappingsFile: path.join(target, 'workspaces.json'),
      legacyGrantsDir: path.join(target, 'workspace-grants'),
    });
const projects = new Projects(target, undefined, undefined, workspaceConfig);
const cwd = process.cwd();
const lifetime = new AbortController();

async function resolveProject() {
  try {
    const list = projects.list();
    const project = projectForDirectory(list, cwd);
    if (project && 'redirectedFrom' in project) {
      process.stderr.write(`[synaptex] 工作区目录已重定向，请改用新路径：${project.path}\n`);
    }
    return project;
  } catch {
    throw new Error('无法读取工作区登记，请检查用户 Node 服务和项目目录。');
  }
}

async function serviceUrl(): Promise<string> {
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
  if (operation.startsWith('redirect')) {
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
  const abort = AbortSignal.any([signal, lifetime.signal]);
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
    }, CallToolResultSchema, { signal: abort });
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
