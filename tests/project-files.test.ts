import assert from 'node:assert/strict';
import {
  existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse as parseToml } from 'smol-toml';
import { connectProjectAgent, projectAgents } from '../src/integration/project-files.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const url = 'http://127.0.0.1:4318/mcp/project-a';

function workspace(t: TestContext): string {
  const dir = makeTempDir('project-files-');
  t.after(() => cleanupTempDir(dir));
  return dir;
}

test('检测项目 MCP 不创建配置。逐个接入只修改所选项目，重复操作保持原文', t => {
  const a = workspace(t);
  const b = workspace(t);
  const folders = ['.agents', '.claude', '.codex'];
  for (const folder of folders) mkdirSync(path.join(a, folder));
  const view = projectAgents(a, url);
  assert.deepEqual(view.map(entry => entry.path), ['.codex/config.toml', '.mcp.json', '.agents/mcp.json']);
  assert.ok(view.every(entry => !entry.connected && !entry.error));
  assert.throws(() => connectProjectAgent(a, url, '../other'), /不支持/);
  assert.deepEqual(readdirSync(a).sort(), folders);
  for (const [index, entry] of view.entries()) {
    connectProjectAgent(a, url, entry.id);
    assert.deepEqual(projectAgents(a, url).map(x => x.connected), view.map((_, i) => i <= index));
    const file = path.join(a, entry.path);
    const text = readFileSync(file, 'utf8');
    if (entry.id === 'codex') {
      assert.deepEqual(structuredClone(parseToml(text).mcp_servers), { synaptex: { url } });
    } else {
      assert.deepEqual(JSON.parse(text), { mcpServers: { synaptex: { type: 'http', url } } });
    }
    connectProjectAgent(a, url, entry.id);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
  assert.deepEqual(projectAgents(b, url), []);
  assert.deepEqual(readdirSync(b), []);
});

test('Codex 保留注释、其它服务器、换行和字符串内的伪表头', t => {
  const root = workspace(t);
  mkdirSync(path.join(root, '.codex'));
  const file = path.join(root, '.codex/config.toml');
  const old = '# 注释\r\nexample = "[mcp_servers.synaptex]"\r\n[mcp_servers.other]\r\ncommand = "tool"';
  writeFileSync(file, old);
  connectProjectAgent(root, url, 'codex');
  const text = readFileSync(file, 'utf8');
  assert.ok(text.startsWith(old + '\r\n\r\n[mcp_servers.synaptex]\r\n'));
  assert.deepEqual(structuredClone(parseToml(text).mcp_servers), { other: { command: 'tool' }, synaptex: { url } });
});

test('Claude 与 .agents 合并 JSON 不损失已有整数精度、不回传其它服务字段', t => {
  const root = workspace(t);
  mkdirSync(path.join(root, '.agents'));
  mkdirSync(path.join(root, '.claude'));
  for (const [id, name] of [['agents', '.agents/mcp.json'], ['claude', '.mcp.json']] as const) {
    const file = path.join(root, name);
    const other = '"other": { "command": "example-private-value", "serial": 9223372036854775807 }';
    writeFileSync(file, '{"field":1,"mcpServers":{' + other + '}}');
    connectProjectAgent(root, url, id);
    const result = readFileSync(file, 'utf8');
    assert.ok(result.includes(other));
    assert.equal(JSON.parse(result).field, 1);
    assert.deepEqual(JSON.parse(result).mcpServers.synaptex, { type: 'http', url });
    assert.doesNotMatch(JSON.stringify(projectAgents(root, url)), /example-private-value/);
  }
});

test('损坏、重复键、禁用和同名冲突均不覆盖文件或暴露原文', t => {
  const root = workspace(t);
  mkdirSync(path.join(root, '.codex'));
  mkdirSync(path.join(root, '.claude'));
  for (const [id, name, values] of [
    ['codex', '.codex/config.toml', [
      'not valid = example-private-value',
      '[mcp_servers.synaptex]\nurl = "' + url + '"\nenabled = false',
      'mcp_servers.synaptex.url = "example-private-value"',
      'mcp_servers = { other = { command = "tool" } }',
    ]],
    ['claude', '.mcp.json', [
      '{"key": example-private-value}', '{"mcpServers":[]}', 'null', '',
      '{"mcpServers":{"synaptex":{"url":"' + url + '"}}}',
      '{"mcpServers":{"synaptex":{"type":"http","url":"example-private-value"}}}',
      '{"mcpServers":{},"mcpServers":{}}',
      Buffer.from([0xff, 0x00]),
    ]],
  ] as const) {
    const file = path.join(root, name);
    for (const value of values) {
      writeFileSync(file, value);
      const status = projectAgents(root, url).find(entry => entry.id === id)!;
      assert.equal(status.connected, false);
      assert.ok(status.error, '预期拒绝配置 ' + name + ' ' + value);
      assert.doesNotMatch(status.error, /example-private-value/);
      assert.throws(() => connectProjectAgent(root, url, id), { message: status.error });
      assert.deepEqual(readFileSync(file), Buffer.from(value));
    }
  }
});

test('Codex 识别项目内的目录联接，接入写到真实目录并保留联接', t => {
  const root = workspace(t);
  const real = path.join(root, '.agents', 'codex');
  const alias = path.join(root, '.codex');
  mkdirSync(real, { recursive: true });
  symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const file = path.join(real, 'config.toml');
  writeFileSync(file, '# keep\n');
  assert.equal(projectAgents(root, url).find(x => x.id === 'codex')?.connected, false);
  connectProjectAgent(root, url, 'codex');
  assert.equal(projectAgents(root, url).find(x => x.id === 'codex')?.connected, true);
  assert.ok(lstatSync(alias).isSymbolicLink());
  assert.ok(readFileSync(file, 'utf8').startsWith('# keep\n'));
  assert.equal(readFileSync(path.join(alias, 'config.toml'), 'utf8'), readFileSync(file, 'utf8'));
});

test('Claude 的项目内双硬链接保留同一文件、原有配置和重复接入幂等性', t => {
  const root = workspace(t);
  mkdirSync(path.join(root, '.claude'));
  mkdirSync(path.join(root, '.agents', 'claude'), { recursive: true });
  const first = path.join(root, '.mcp.json');
  const peer = path.join(root, '.agents', 'claude', 'mcp.json');
  const original = '{"mcpServers":{"other":{"command":"保留我","n":9223372036854775807}}}';
  writeFileSync(peer, original);
  linkSync(peer, first);
  const identity = lstatSync(peer, { bigint: true }).ino;
  const view = () => projectAgents(root, url).find(x => x.id === 'claude')!;
  assert.equal(view().error, undefined);
  assert.equal(readFileSync(peer, 'utf8'), original);
  connectProjectAgent(root, url, 'claude');
  const saved = readFileSync(peer, 'utf8');
  assert.equal(JSON.parse(saved).mcpServers.synaptex.url, url);
  assert.ok(saved.includes('保留我') && saved.includes('9223372036854775807'));
  assert.ok(view().connected);
  connectProjectAgent(root, url, 'claude');
  for (const file of [first, peer]) {
    assert.equal(lstatSync(file, { bigint: true }).ino, identity);
    assert.equal(lstatSync(file).nlink, 2);
    assert.equal(readFileSync(file, 'utf8'), saved);
  }
  linkSync(peer, path.join(workspace(t), 'third.json'));
  assert.match(view().error!, /链接/);
  assert.throws(() => connectProjectAgent(root, url, 'claude'), /链接/);
});

test('即使文件名匹配，Claude 硬链接的另一端也不能经联接指向外部', t => {
  const root = workspace(t);
  const other = workspace(t);
  mkdirSync(path.join(root, '.claude'));
  mkdirSync(path.join(root, '.agents'));
  symlinkSync(other, path.join(root, '.agents', 'claude'), process.platform === 'win32' ? 'junction' : 'dir');
  const external = path.join(other, 'mcp.json');
  writeFileSync(external, '{}');
  linkSync(external, path.join(root, '.mcp.json'));
  assert.throws(() => connectProjectAgent(root, url, 'claude'), /链接/);
  assert.equal(readFileSync(external, 'utf8'), '{}');
});

test('拒绝外部目录链接、未知文件硬链接和经目录链接进入的工作区', t => {
  const root = workspace(t);
  const other = workspace(t);
  const alias = path.join(root, '.codex');
  symlinkSync(other, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => connectProjectAgent(root, url, 'codex'), /链接/);
  assert.throws(() => connectProjectAgent(alias, url, 'agents'), /链接/);
  assert.equal(existsSync(path.join(other, 'config.toml')), false);
  assert.equal(existsSync(path.join(other, '.agents')), false);
  assert.deepEqual(projectAgents(root, url), []);
  mkdirSync(path.join(root, '.claude'));
  const file = path.join(other, 'other.json');
  writeFileSync(file, '{}');
  linkSync(file, path.join(root, '.mcp.json'));
  assert.throws(() => connectProjectAgent(root, url, 'claude'), /链接/);
  assert.equal(readFileSync(file, 'utf8'), '{}');
});
