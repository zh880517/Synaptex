import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { Projects } from '../src/integration/agents.js';
import { connectProjectAgent, projectAgents } from '../src/integration/project-files.js';
import { attachWindowsPipe } from '../src/server/windows-pipe.js';
import type { HttpConsoleDeps } from '../src/server/index.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const exe = 'C:\\Program Files\\Synaptex\\Synaptex.exe';
const connection = { url: 'http://127.0.0.1:4318/mcp/abc', stdio: { command: exe, args: ['mcp'] } };
const old = { command: 'C:\\Program Files\\nodejs\\node.exe',
  args: ['C:\\Program Files\\Synaptex\\dist\\src\\server\\mcp-stdio.js', 'http://127.0.0.1:4318'] };

test('Windows EXE 迁移旧 Node 配置，保留其他 MCP 和自定义字段冲突', t => {
  const root = makeTempDir('windows-config-');
  t.after(() => cleanupTempDir(root));
  for (const sub of ['.codex', '.agents']) mkdirSync(path.join(root, sub));
  const toml = path.join(root, '.codex/config.toml');
  const json = path.join(root, '.agents/mcp.json');
  const prior = '# keep\r\n[mcp_servers.other]\r\ncommand = "other"\r\n';
  writeFileSync(toml, prior + '[mcp_servers.synaptex]\r\ncommand = ' + JSON.stringify(old.command)
    + '\r\nargs = ' + JSON.stringify(old.args) + '\r\n');
  const original = JSON.stringify({ mcpServers: { other: { command: 'other' }, synaptex: { type: 'stdio', ...old } } });
  writeFileSync(json, original);
  assert.deepEqual(projectAgents(root, connection).map(a => a.transport), ['node-stdio', 'node-stdio']);
  for (const id of ['agents', 'codex']) connectProjectAgent(root, connection, id, true);
  assert.deepEqual(projectAgents(root, connection).map(a => a.transport), ['stdio', 'stdio']);
  assert.ok(readFileSync(toml, 'utf8').startsWith(prior));
  assert.ok(!readFileSync(toml, 'utf8').includes('4318'));
  assert.deepEqual(JSON.parse(readFileSync(json, 'utf8')).mcpServers,
    { other: { command: 'other' }, synaptex: { type: 'stdio', ...connection.stdio } });
  const custom = original.replace('"type"', '"env":{},"type"');
  writeFileSync(json, custom);
  assert.throws(() => connectProjectAgent(root, connection, 'agents', true), /自定义/);
  assert.equal(readFileSync(json, 'utf8'), custom);
});

test('独立版管道按客户端隔离同号请求，透传聊天，重读服务快照和工作区登记', {skip: process.platform !== 'win32'}, async t => {
  const dir = makeTempDir('windows-pipe-');
  const root = makeTempDir('project-', dir);
  const sub = makeTempDir('child-', root);
  const projects = new Projects(dir);
  const input = new PassThrough(), output = new PassThrough();
  const replies: string[] = [];
  output.on('data', part => replies.push(part.toString().trim()));
  let serial = 0;
  const detach = attachWindowsPipe(() => ({
    config: defaultConfig(), console: { projects } as HttpConsoleDeps,
    gateway: { search: async () => assert.fail('global') },
    workspaceAnswer: { async answerWorkspace(args) {
      assert.equal(args.workspace, root);
      assert.equal(args.projectBound, true);
      return { query: args.query, text: args.conversation?.threadId + '/' + (++serial),
        answered: true, results: [], degraded: false, latencyMs: 0 };
    } },
  }), input, output);
  t.after(() => { detach(); cleanupTempDir(dir); });
  await projects.action('add', {path: root}, '');
  assert.equal(replies.shift(), '@ready');
  const ask = async (id: string, args = {}) => {
    input.write(id + ':' + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'synaptex_answer', arguments: {query: '问题', ...args}, _meta: { threadId: 'chat-' + id } } }) + '\n');
    for (let i = 0; i < 100; i++) {
      const pos = replies.findIndex(line => line.startsWith('@mcp:' + id + ':'));
      if (pos >= 0) return JSON.parse(replies.splice(pos, 1)[0]!.slice(6 + id.length)).result;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('管道未应答');
  };
  for (const id of ['1', '2']) input.write(id + '+' + Buffer.from(sub).toString('base64') + '\n');
  const [one, two] = await Promise.all([ask('1'), ask('2')]);
  assert.match(one.content[0].text, /chat-1/);
  assert.match(two.content[0].text, /chat-2/);
  assert.equal((await ask('1', {workspace: dir})).isError, true);
  input.write('1-\n');
  await projects.action('add', {path: sub}, '');
  assert.equal((await ask('2')).isError, true);
  assert.equal(serial, 2);
});
