import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { defaultConfig, DEFAULT_EMBEDDING } from '../src/config.js';
import { Projects } from '../src/integration/agents.js';
import { mcpConnection } from '../src/integration/project-files.js';
import { localService } from '../src/service/instance-lock.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

async function availablePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

test('真实 stdio 代理按启动目录选最近登记，冷启动共享后台，移除后不回退到父项目', async t => {
  const dir = makeTempDir('stdio-proxy-');
  const clients: Client[] = [];
  const lock = path.join(dir, 'synaptex.lock');
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    const url = localService(dir)?.url;
    if (url) {
      const response = await fetch(url + '/api/shutdown', {
        method: 'POST', headers: { 'x-synaptex-request': '1', 'content-type': 'application/json' },
      });
      assert.equal(response.status, 202);
      for (let i = 0; i < 200 && existsSync(lock); i++) await delay(50);
      assert.ok(!existsSync(lock));
    }
    cleanupTempDir(dir);
  });
  const config = defaultConfig();
  config.server.port = await availablePort();
  config.embedding = { ...DEFAULT_EMBEDDING, mode: 'fulltext' };
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const projects = new Projects(dir);
  const root = makeTempDir('main-', dir);
  const nested = makeTempDir('nested-', root);
  const other = root + '-other';
  mkdirSync(other);
  for (const [folder, text] of [[root, 'mainAlpha'], [nested, 'nestedBeta']] as const) {
    mkdirSync(path.join(folder, 'docs'));
    mkdirSync(path.join(folder, '.synaptex'));
    writeFileSync(path.join(folder, '.synaptex/config.json'), JSON.stringify({ version: 1, include: ['docs/**/*.md'] }));
    writeFileSync(path.join(folder, 'docs/a.md'), '# FormulaLookup\n\n' + text);
    await projects.action('add', { path: folder }, '');
  }
  const { stdio } = mcpConnection('http://127.0.0.1/mcp/test', dir);
  async function open(cwd: string, target = dir) {
    const client = new Client({ name: 'stdio-test', version: '1' });
    clients.push(client);
    await client.connect(new StdioClientTransport({ ...stdio, args: [stdio.args[0]!, target], cwd,
      env: { SYNAPTEX_PORT: String(config.server.port) } }));
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name), ['synaptex_answer', 'synaptex_project_configure']);
    assert.ok(tools.tools[0]?.inputSchema.properties?.source);
    return (extra = {}) => client.callTool({ name: 'synaptex_answer', arguments: { query: 'FormulaLookup', ...extra } });
  }
  const outside = await open(other);
  assert.match(JSON.stringify(await outside()), /不在已登记/);
  assert.equal(existsSync(lock), false);
  const [parent, child] = await Promise.all([open(root), open(path.join(nested, 'docs'))]);
  const [a, b] = await Promise.all([parent(), child({ topK: 1 })]);
  assert.match(JSON.stringify(a), /mainAlpha/);
  assert.match(JSON.stringify(b), /nestedBeta/);
  assert.doesNotMatch(JSON.stringify(b), /mainAlpha/);
  const before = readFileSync(lock, 'utf8');
  const managed = await open(nested, localService(dir)!.url!);
  assert.match(JSON.stringify(await managed()), /nestedBeta/);
  assert.equal((await managed({ workspace: root })).isError, true);
  assert.equal((await child({ source: 'absent' })).isError, true);
  assert.equal((await child({ scopes: ['global'] })).isError, true);
  await projects.action('remove', { id: projects.list().find(p => p.path === nested)!.id }, '');
  for (const ask of [managed, child]) assert.match(JSON.stringify(await ask()), /登记已变化/);
  assert.equal(readFileSync(lock, 'utf8'), before);
});

test('代理不使用抢锁阶段的预定端口、非回环地址或锁文件内任意 URL', t => {
  const dir = makeTempDir('stdio-lock-');
  t.after(() => cleanupTempDir(dir));
  const write = (host: string, ready: boolean) => writeFileSync(path.join(dir, 'synaptex.lock'),
    JSON.stringify({ pid: process.pid, host, port: 1111, url: 'https://example.invalid', ready }));
  write('127.0.0.1', false);
  assert.equal(localService(dir)?.url, undefined);
  write('example.invalid', true);
  assert.throws(() => localService(dir));
  write('::1', true);
  assert.equal(localService(dir)?.url, 'http://[::1]:1111');
});
