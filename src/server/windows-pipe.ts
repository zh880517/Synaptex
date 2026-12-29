import { createInterface } from 'node:readline';
import { PassThrough, Writable, type Readable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { projectForDirectory } from '../integration/agents.js';
import { answerProject, createProjectMcpServer } from '../mcp.js';
import { configureProject, type ProjectConfigureRequest } from '../workspace/project-configure.js';
import type { HttpServerOptions } from './types.js';

/** Windows 宿主为每个管道分配独立编号。宿主与子进程之间只有私有标准流。 */
export function attachWindowsPipe(current: () => HttpServerOptions, input: Readable, output: Writable) {
  const clients = new Map<string, { write(line: string): void; close(): void }>();
  const lines = createInterface({ input, crlfDelay: Infinity });
  function open(id: string, cwd: string) {
    const stream = new PassThrough();
    let binding: ReturnType<typeof projectForDirectory>;
    const resolveBinding = (snapshot: HttpServerOptions) => {
      let project: typeof binding;
      try {
        if (/^[a-z]:[\\/]/i.test(cwd)) project = projectForDirectory(snapshot.console?.projects?.list(), cwd);
      } catch { /* 登记变更、目录失效或不属于项目都拒绝。 */ }
      binding ??= project;
      if (!project || binding?.id !== project.id || binding.path !== project.path) {
        throw new Error('启动目录未登记或登记已变化，请从项目目录重新启动客户端。');
      }
      return project;
    };
    const manage = (input: ProjectConfigureRequest): unknown => {
      const snapshot = current();
      const project = resolveBinding(snapshot);
      const operation = input.operation ?? input.action ?? 'state';
      if (operation.startsWith('redirect')) {
        if (!snapshot.console?.projects) throw new Error('项目登记不可用');
        return snapshot.console.projects.action(operation, { ...input, id: project.id }, 'http://127.0.0.1');
      }
      return configureProject(project.path, input, {
        details: () => ({
          project: { id: project.id, path: project.path, currentPath: project.path, aliases: project.aliases ?? [], name: project.name },
          mcp: { bound: true, tools: ['synaptex_answer', 'synaptex_project_configure'] },
        }),
      });
    };
    const server = createProjectMcpServer(async (args, _signal, chat) => {
      const snapshot = current();
      let project: typeof binding;
      try { project = resolveBinding(snapshot); }
      catch (error) { return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '启动目录未登记。' }] }; }
      const ask = () => answerProject({ ...snapshot, projectId: project.id }, project.path, args, chat);
      return snapshot.console?.updates ? snapshot.console.updates.track(ask) : ask();
    }, manage, manage);
    const sink = new Writable({
      write(chunk, _encoding, done) {
        if (!clients.has(id)) return done();
        output.write('@mcp:' + id + ':' + chunk.toString(), done);
      },
    });
    const connection = {
      write: (line: string) => { stream.write(line + '\n'); },
      close: () => { clients.delete(id); stream.end(); void server.close().catch(() => {}); },
    };
    clients.set(id, connection);
    void server.connect(new StdioServerTransport(stream, sink)).catch(connection.close);
  }
  lines.on('line', line => {
    if (line === 'stop') { void current().console?.shutdown?.(); return; }
    const match = /^([0-9]{1,10})([+:-])/.exec(line);
    if (!match) return;
    const id = match[1]!;
    const data = line.slice(match[0].length);
    const client = clients.get(id);
    if (match[2] === '+' && !client) open(id, Buffer.from(data, 'base64').toString('utf8'));
    else if (match[2] === '-') client?.close();
    else if (match[2] === ':') client?.write(data);
  });
  const close = () => {
    for (const client of clients.values()) client.close();
    lines.close();
    // Windows 匿名管道仍有未结束的读取时，仅 pause 会让进程继续等待宿主。
    input.destroy();
  };
  lines.once('close', () => { for (const client of clients.values()) client.close(); });
  output.write('@ready\n');
  return close;
}
