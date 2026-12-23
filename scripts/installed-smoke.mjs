/** Windows 隔离安装验收。仅接受 makeTempDir 下的已安装包，始终新建数据目录。 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { cleanupTempDir, makeTempDir, TEMP_ROOT } from '../dist/tests/helpers/tmp.js';
import { startOpenVikingMock } from '../dist/tests/helpers/openviking-mock.js';
import { registerProjectMcp } from '../dist/tests/helpers/project-mcp.js';

assert.equal(process.platform, 'win32', 'requires Windows DPAPI');
const entry = realpathSync(path.join(process.argv[2], 'dist/src/server/main.js'));
const relative = path.relative(realpathSync(TEMP_ROOT), entry);
assert(!path.isAbsolute(relative) && !relative.startsWith('..') && relative.endsWith(
  path.normalize('node_modules/@synaptex/cli/dist/src/server/main.js'),
));
const root = makeTempDir('installed-');
const data = makeTempDir('data-', root);
const workspace = makeTempDir('workspace-', root);
console.log(root);
writeFileSync(path.join(workspace, 'example.txt'), 'LocalValue = 73\n');
const project = 'acceptance-' + randomUUID();
const query = 'Shared';
const uri = 'viking://kb/common.md';
const sources = await Promise.all(['Alpha', 'Bravo'].map(name => startOpenVikingMock({
  docs: [{ uri, content: 'intro\n## Shared\n' + name + ' one\n## Shared\n' + name + ' two' }],
})));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

// 只在模型边界模拟 OpenAI 流式应答，工具调用由安装包内的 DSH 执行。
const calls = [];
const model = createServer(async (req, res) => {
  let body = '';
  for await (const buf of req) body += buf;
  const { messages, tools, model } = JSON.parse(body);
  const names = (tools ?? []).map(tool => tool.function.name);
  const code = names.includes('code_grep');
  const last = messages.at(-1);
  const evidence = last.role === 'tool' ? JSON.stringify(last.content) : '';
  const tool = code ? 'code_grep' : 'knowledge_search';
  const requestTool = !evidence && names.includes(tool);
  const invocation = { name: tool, arguments: JSON.stringify(code ? { pattern: 'LocalValue' } : { query }) };
  let content;
  if (JSON.stringify(messages).includes('BatchGuide')) {
    content = evidence.includes('BatchNew') ? 'DSH BatchNew' : evidence.includes('BatchOld') ? 'DSH BatchOld' : 'missing guide';
  } else if (code) {
    content = evidence.includes('LocalValue = 73') ? 'LocalValue = 73 (example.txt:1)' : 'no evidence';
  } else {
    const text = evidence || JSON.stringify(messages);
    const ref = text.match(/Shared ⟦[^⟧]+⟧/)?.[0];
    content = JSON.stringify({ answerable: true, points: [
      { text: 'Alpha one', citations: [evidence ? uri + '#' + ref : 'S1'] },
    ] });
  }
  calls.push({ names, tool: requestTool ? tool : null, receivedEvidence: !!evidence });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
    id: 'chatcmpl-local', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n');
  send({ role: 'assistant' });
  send(requestTool ? { tool_calls: [{ index: 0, id: 'call_local', type: 'function', function: invocation }] } : { content });
  send({}, requestTool ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
});
const llm = {
  baseUrl: 'http://127.0.0.1:' + await listen(model) + '/v1', apiKeyEnv: 'SYNAPTEX_ISOLATED_SMOKE_KEY',
  model: 'deepseek-flash', reasoningEffort: 'auto', api: 'chat-completions',
};
const reservation = createServer();
const port = await listen(reservation);
const url = 'http://127.0.0.1:' + port;
const config = path.join(data, 'config.json');
writeFileSync(config, JSON.stringify({
  server: { host: '127.0.0.1', port }, llm,
  openviking: { baseUrl: sources[0].url, kbUri: 'viking://kb', project },
  sources: sources.map(({ url }, i) => ({
    id: i ? 'b' : 'a', baseUrl: url, kbUri: 'viking://kb', project, scope: 'project', enabled: true,
  })),
  gateway: { maxPerDoc: 3 },
}, null, 2) + '\n');
reservation.close();
await once(reservation, 'close');
const child = spawn(process.execPath, [entry], {
  cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, SYNAPTEX_HOME: data, SYNAPTEX_PORT: String(port), [llm.apiKeyEnv]: '',
    SYNAPTEX_CODEGRAPH_PATH: path.join(root, 'unavailable.exe'), TEMP: root, TMP: root },
});
const exited = once(child, 'exit');
let logs = '';
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding('utf8').on('data', chunk => { logs += chunk; });
}
async function api(endpoint, body, method = body ? 'POST' : 'GET', status = 200) {
  const res = await fetch(url + endpoint, {
    method, signal: AbortSignal.timeout(60000),
    headers: { 'content-type': 'application/json', 'x-synaptex-request': '1', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, status, endpoint + ' ' + text.slice(0, 500));
  return text ? JSON.parse(text) : null;
}
let id = 0;
let endpoint;
async function rpc(method, params = {}) {
  const result = await api(endpoint.pathname, { jsonrpc: '2.0', id: ++id, method, params });
  assert(!result.error && !result.result.isError, JSON.stringify(result.error ?? result.result));
  return result.result;
}
async function answer(args) {
  const result = await rpc('tools/call', { name: 'synaptex_answer', arguments: { query, ...args } });
  assert.equal(result.content.length, 1);
  return result.content[0].text;
}
const lock = path.join(data, 'synaptex.lock');
const owned = () => existsSync(lock) && JSON.parse(readFileSync(lock, 'utf8')).pid === child.pid;
const report = { port, node: process.version, calls };
const overview = () => api('/api/settings/overview');
const setKey = async clear => api('/api/settings/llm', {
  ...llm, expectedDigest: (await overview()).config.digest, ...(clear ? { clearKey: true } : { apiKey: randomUUID() }),
}, 'PUT');
let ready = false;
try {
  for (let i = 0; i < 200 && child.exitCode === null; ++i) {
    if (owned() && (await api('/health').catch(() => null))?.project === project) {
      ready = true;
      break;
    }
    await delay(100);
  }
  assert(ready, 'installed service failed to start');
  for (const page of ['/', '/settings']) assert.equal((await fetch(url + page)).status, 200);
  await api('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'POST', 410);
  endpoint = await registerProjectMcp(url, workspace);
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
  assert.deepEqual((await rpc('tools/list')).tools.map(tool => tool.name), ['synaptex_answer']);
  const beforeKey = readFileSync(config, 'utf8');
  assert.equal((await setKey(false)).keySource, 'dpapi');
  assert.equal(readFileSync(config, 'utf8'), beforeKey);
  assert.equal((await overview()).llm.answerAvailable, false);
  await api('/api/answer', { query }, 'POST', 503);
  const hits = () => sources.reduce((sum, source) => sum + source.hits.length, 0);
  const before = hits();
  report.workspace = await answer();
  assert.equal(report.workspace, 'LocalValue = 73 (example.txt:1)');
  assert.equal(hits(), before);
  assert.deepEqual(calls[0].names, ['code_grep']);
  await api('/api/index/rebuild', {});
  assert.equal((await overview()).llm.answerAvailable, true);
  report.index = await api('/api/index/status');
  assert.equal(report.index.documents, 2);
  const { results, queryId } = await api('/api/search', { query, topK: 10 });
  await api('/api/feedback', { queryId, usedIds: [uri] });
  const same = results.filter(row => row.heading === query);
  assert.equal(new Set(same.map(row => row.sectionId)).size, 4);
  const section = '/api/section?' + new URLSearchParams({ uri, heading: query });
  await api(section, undefined, 'GET', 409);
  for (const row of same) {
    const result = await api(section + '&sectionId=' + row.sectionId);
    assert(result.text.includes(row.source === 'a' ? 'Alpha' : 'Bravo') && row.snippet.includes(result.text.trim()));
  }
  report.fast = await api('/api/answer', { query, mode: 'fast' });
  assert.equal(report.fast.degraded, false);
  assert.equal(report.fast.answer.points[0]?.text, 'Alpha one');
  assert(report.fast.answer.citations[0].includes(same[0].sectionId));
  // 两者共用 deep runtime，各自的工具与输出必须隔离。
  [report.deep, report.concurrentWorkspace] = await Promise.all([
    api('/api/answer', { query, mode: 'deep' }), answer({ workspace }),
  ]);
  assert.equal(report.deep.answer.points[0]?.text, 'Alpha one');
  assert.equal(report.concurrentWorkspace, report.workspace);
  assert(calls.some(call => call.tool === 'knowledge_search'));
  await setKey(true);
  assert.equal((await overview()).llm.answerAvailable, false);
  assert.deepEqual(JSON.parse(await answer({ workspace })).results, []);
  const mappings = await api('/api/settings/workspaces');
  await api('/api/settings/workspaces', {
    workspaces: [{ path: workspace, group: 'a' }], expectedDigest: mappings.digest,
  }, 'PUT');
  report.fallback = JSON.parse(await answer({ topK: 10 }));
  // 单源省略 source 字段，用同 URI、同标题的章节 ID 校验项目隔离。
  const sectionIds = rows => rows.map(row => row.sectionId).sort();
  assert.deepEqual(sectionIds(report.fallback.results), sectionIds(results.filter(row => row.source === 'a')));
  assert.doesNotMatch(JSON.stringify(report.fallback.results), /Bravo/);
  await setKey(false);
  assert.equal((await api('/api/answer', { query, mode: 'fast' })).answer.points[0]?.text, 'Alpha one');
  // 真实包的 DSH 和检索工具。模型仅依据工具回包作答，未发布的变动不能提前可见。
  const guide = path.join(workspace, 'guides');
  mkdirSync(guide);
  mkdirSync(path.join(workspace, '.synaptex'));
  writeFileSync(path.join(workspace, '.synaptex/config.json'), JSON.stringify({
    version: 2, sources: [{ id: 'guides', name: 'Guides', root: 'guides', sync: 'publish', include: ['**/*.md'] }],
  }));
  const stamp = path.join(guide, '.synaptex-revision');
  const topic = path.join(guide, 'guide.md');
  writeFileSync(topic, '# BatchGuide\n## Shared\nBatchOld BatchGuide');
  writeFileSync(stamp, randomUUID());
  const askGuide = () => answer({ query: 'BatchGuide', source: 'guides' });
  const requests = hits();
  assert.equal(await askGuide(), 'DSH BatchOld');
  writeFileSync(topic, '# BatchGuide\n## Shared\nBatchNew BatchGuide');
  assert.equal(await askGuide(), 'DSH BatchOld');
  writeFileSync(stamp, randomUUID());
  assert.equal(await askGuide(), 'DSH BatchNew');
  assert.equal(hits(), requests);
  await setKey(true);
  await assert.rejects(askGuide(), /DSH/);
  report.passed = true;
} finally {
  try {
    if (ready && owned()) await api('/api/shutdown', {}, 'POST', 202);
    const [code] = await Promise.race([exited, delay(15000, [null], { ref: false })]);
    report.exit = code;
    assert.equal(code, 0);
    assert(!existsSync(lock));
  } finally {
    model.close();
    await Promise.all(sources.map(source => source.close()));
    writeFileSync(path.join(root, 'service.log'), logs);
    writeFileSync(path.join(root, 'smoke.json'), JSON.stringify(report, null, 2));
    if (child.exitCode !== null && !existsSync(lock)) {
      cleanupTempDir(data);
      cleanupTempDir(workspace);
    }
  }
}
console.log('HTTP, MCP, DPAPI, DSH, shutdown OK');
