// Read-only installed service checks. Run from a registered project after deploying the Windows EXE.
import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const command = 'C:\\Program Files\\Synaptex\\Synaptex.exe';
const origin = 'http://127.0.0.1:4318';
const { projects } = await (await fetch(origin + '/api/projects')).json();
const project = projects.find(item => !path.relative(item.path, process.cwd()));
assert.ok(project, 'Run from the registered project root');
const rejected = await fetch(origin + '/mcp/' + project.id, { method: 'POST' });
assert.equal(rejected.status, 410);

async function verify(cwd) {
  const client = new Client({ name: 'installed-pipe', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command, args: ['mcp'], cwd, env: { PATH: 'C:\\Windows\\System32' },
    }), { timeout: 15000 });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ['synaptex_answer']);
    const reply = await client.callTool({ name: tools[0].name,
      arguments: { query: '范围校验', workspace: path.dirname(project.path) } });
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /仅能访问绑定/);
    console.log('stdio and project isolation OK', cwd);
  } finally { await client.close(); }
}
await Promise.all([verify(project.path), verify(path.join(project.path, 'docs'))]);
