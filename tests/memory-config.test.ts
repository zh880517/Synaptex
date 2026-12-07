/**
 * M1.3 T1：记忆联邦类型 / 配置派生 / 超时工具的契约测试。
 *
 * 覆盖 plan §2.1/§2.2/§4.1：默认关闭、合法配置规范化、各类非法配置在 loadConfig 期 fail fast、
 * timeoutMs/quota/snippetChars/maxRefs 边界、scopeMap、旧 SearchResponse 序列化逐字不变、
 * withTimeout/withAbortTimeout 的真实计时与中止行为。
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  defaultConfig,
  initConfig,
  loadConfig,
  resolveMemoryTools,
  resolveSources,
  validateMemoryTools,
} from '../src/config.js';
import {
  TimeoutError,
  isAbortError,
  isTimeoutError,
  withAbortTimeout,
  withTimeout,
} from '../src/sources/timeout.js';
import type {
  AppConfig,
  FederationConfig,
  MemoryToolConfig,
  SearchContext,
  SearchResponse,
  ToolRef,
} from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

function configWith(patch: Partial<AppConfig>): AppConfig {
  return { ...defaultConfig(), ...patch };
}

function configWithFederation(federation: FederationConfig, memoryTools?: MemoryToolConfig[]): AppConfig {
  return configWith({ federation, ...(memoryTools === undefined ? {} : { memoryTools }) });
}

/** 合法 http 工具的最小形状。 */
function httpTool(partial: Partial<MemoryToolConfig> = {}): MemoryToolConfig {
  return { id: 'ovmem', transport: 'http', url: 'http://127.0.0.1:1933', ...partial };
}

/** 合法 mcp stdio 工具的完整形状。 */
function mcpCommandTool(partial: Partial<MemoryToolConfig> = {}): MemoryToolConfig {
  return {
    id: 'dshmem',
    transport: 'mcp',
    command: 'node',
    args: ['server.mjs'],
    env: { OV_TOKEN: 'secret' },
    tool: 'search',
    ...partial,
  };
}

function tempConfig(payload: unknown): { dir: string; file: string } {
  const dir = makeTempDir('synaptex-memory-config-');
  const file = path.join(dir, 'config.json');
  writeFileSync(file, JSON.stringify(payload), 'utf8');
  return { dir, file };
}

// ---- defaultConfig / resolveMemoryTools 派生 ----

test('defaultConfig：不落 memoryTools/federation 键（旧配置面不变）', () => {
  const config = defaultConfig();
  assert.deepEqual(Object.keys(config).sort(), ['answer', 'gateway', 'llm', 'openviking', 'server']);
  assert.equal(config.memoryTools, undefined);
  assert.equal(config.federation, undefined);
});

test('resolveMemoryTools：无新配置时默认关闭并派生缺省值', () => {
  assert.deepEqual(resolveMemoryTools(defaultConfig()), {
    enabled: false,
    maxRefs: 3,
    perToolLimit: 3,
    timeoutMs: 800,
    tools: [],
  });
});

test('resolveMemoryTools：合法 http 工具规范化（trim/缺省填充/federation 缺省继承）', () => {
  const config = configWithFederation(
    { enabled: true, perToolLimit: 2, timeoutMs: 900 },
    [httpTool({
      id: ' ovmem ',
      url: ' http://127.0.0.1:1933/ ',
      scopeMap: { ' mltrunk ': ' viking://user/default/memories ' },
    })],
  );
  const resolved = resolveMemoryTools(config);
  assert.equal(resolved.enabled, true);
  assert.equal(resolved.maxRefs, 3);
  assert.equal(resolved.perToolLimit, 2);
  assert.equal(resolved.timeoutMs, 900);
  assert.deepEqual(resolved.tools, [{
    id: 'ovmem',
    transport: 'http',
    enabled: true,
    url: 'http://127.0.0.1:1933/',
    searchPath: '/api/v1/search/find',
    timeoutMs: 900,
    quota: 2,
    snippetChars: 240,
    scopeMap: { mltrunk: 'viking://user/default/memories' },
  }]);
});

test('resolveMemoryTools：perToolLimit 缺省 = maxRefs', () => {
  const resolved = resolveMemoryTools(configWithFederation(
    { enabled: true, maxRefs: 5 },
    [httpTool()],
  ));
  assert.equal(resolved.perToolLimit, 5);
  assert.equal(resolved.tools[0]?.quota, 5);
});

test('resolveMemoryTools：合法 mcp url 形态保留字段、tool 缺省 find', () => {
  const resolved = resolveMemoryTools(configWithFederation(
    { enabled: true, maxRefs: 5 },
    [{
      id: 'dshmem',
      transport: 'mcp',
      url: 'http://127.0.0.1:1933/mcp',
      targetUri: 'viking://user/default/memories',
      timeoutMs: 300,
      snippetChars: 120,
    }],
  ));
  assert.deepEqual(resolved.tools, [{
    id: 'dshmem',
    transport: 'mcp',
    enabled: true,
    tool: 'find',
    timeoutMs: 300,
    quota: 5,
    snippetChars: 120,
    url: 'http://127.0.0.1:1933/mcp',
    targetUri: 'viking://user/default/memories',
  }]);
});

test('validateMemoryTools：mcp command+args+env 形态保留字段', () => {
  const normalized = validateMemoryTools([mcpCommandTool()]);
  assert.deepEqual(normalized, [{
    id: 'dshmem',
    transport: 'mcp',
    enabled: true,
    tool: 'search',
    timeoutMs: 800,
    quota: 3,
    snippetChars: 240,
    command: 'node',
    args: ['server.mjs'],
    env: { OV_TOKEN: 'secret' },
  }]);
});

test('validateMemoryTools：可注入缺省值（quota=perToolLimit、timeoutMs 继承）', () => {
  const normalized = validateMemoryTools([httpTool()], { perToolLimit: 1, timeoutMs: 250 });
  assert.equal(normalized[0]?.quota, 1);
  assert.equal(normalized[0]?.timeoutMs, 250);
});

test('resolveMemoryTools：enabled 只由 federation.enabled 决定（有 tools 也默认关闭）', () => {
  const resolved = resolveMemoryTools(configWith({ memoryTools: [httpTool()] }));
  assert.equal(resolved.enabled, false);
  assert.equal(resolved.tools.length, 1);
});

test('resolveMemoryTools：federation.enabled 非布尔 fail fast', () => {
  for (const value of ['yes', 1, null] as unknown[]) {
    assert.throws(
      () => resolveMemoryTools(configWith({ federation: { enabled: value as boolean } })),
      /federation\.enabled 需为布尔值/,
      String(value),
    );
  }
});

test('resolveMemoryTools：memoryTools 非数组 fail fast（null/对象/字符串）', () => {
  for (const value of ['not-array', null, { id: 'a' }] as unknown[]) {
    assert.throws(
      () => resolveMemoryTools(configWith({ memoryTools: value as MemoryToolConfig[] })),
      /memoryTools 需为数组/,
      String(value),
    );
  }
});

test('resolveMemoryTools：federation 非对象 fail fast', () => {
  for (const value of ['on', null, []] as unknown[]) {
    assert.throws(
      () => resolveMemoryTools(configWith({ federation: value as FederationConfig })),
      /federation 需为对象/,
      String(value),
    );
  }
});

// ---- 工具级非法配置 ----

test('validateMemoryTools：id 不能为空且 trim 后不得重复', () => {
  assert.throws(() => validateMemoryTools([httpTool({ id: '  ' })]), /memoryTools\[0\]\.id 不能为空/);
  assert.throws(
    () => validateMemoryTools([httpTool({ id: ' ovmem ' }), httpTool({ id: 'ovmem' })]),
    /重复 id: ovmem/,
  );
});

test('validateMemoryTools：transport 只允许 http/mcp', () => {
  for (const transport of ['rpc', 'HTTP', null] as unknown[]) {
    assert.throws(
      () => validateMemoryTools([httpTool({ transport: transport as MemoryToolConfig['transport'] })]),
      /transport 需为 http\/mcp/,
      String(transport),
    );
  }
});

test('validateMemoryTools：http 必须 url，且不得携带 mcp 专属字段', () => {
  assert.throws(() => validateMemoryTools([{ id: 'a', transport: 'http' }]), /memoryTools\[0\]\.url 不能为空/);
  const cases: Array<[string, Partial<MemoryToolConfig>, RegExp]> = [
    ['command', { command: 'node' }, /transport=http 时不能提供 command/],
    ['args', { args: ['x'] }, /transport=http 时不能提供 args/],
    ['env', { env: { A: 'b' } }, /transport=http 时不能提供 env/],
    ['tool', { tool: 'find' }, /transport=http 时不能提供 tool/],
  ];
  for (const [name, partial, pattern] of cases) {
    assert.throws(() => validateMemoryTools([httpTool(partial)]), pattern, name);
  }
});

test('validateMemoryTools：http/mcp 的 url 含 userinfo 凭据一律 fail fast，错误消息不回显凭据', () => {
  const password = 's3cr3t-token';
  const username = 'alice';
  const cases: Array<{ name: string; tool: MemoryToolConfig }> = [
    { name: 'http 用户名+密码', tool: httpTool({ url: `http://${username}:${password}@127.0.0.1:1933` }) },
    {
      name: 'mcp url 用户名+密码',
      tool: { id: 'dshmem', transport: 'mcp', url: `http://${username}:${password}@127.0.0.1:1933/mcp` },
    },
    { name: '仅用户名', tool: httpTool({ url: `http://${username}@127.0.0.1:1933` }) },
  ];
  for (const { name, tool } of cases) {
    assert.throws(
      () => validateMemoryTools([tool]),
      (error: unknown) => {
        assert.equal(error instanceof Error, true, name);
        const message = (error as Error).message;
        assert.match(message, /不能包含 URL 凭据（userinfo）/, name);
        assert.match(message, /http:\/\/\*\*\*@127\.0\.0\.1:1933/, `${name}: 只给半脱敏 URL`);
        assert.equal(message.includes(password), false, `${name}: 不得回显密码`);
        assert.equal(message.includes(username), false, `${name}: 不得回显用户名`);
        return true;
      },
      name,
    );
    // resolveMemoryTools / loadConfig 同源校验：即使 federation 关闭也在解析期拒绝。
    assert.throws(
      () => resolveMemoryTools(configWithFederation({ enabled: false }, [tool])),
      /不能包含 URL 凭据（userinfo）/,
      name,
    );
  }
});

test('loadConfig：url 含 userinfo 凭据的 memoryTools 加载期 fail fast（http/mcp，消息不含凭据）', () => {
  const password = 's3cr3t-token';
  const username = 'alice';
  const httpCred = tempConfig({
    memoryTools: [{ id: 'ovmem', transport: 'http', url: `http://${username}:${password}@127.0.0.1:1933` }],
  });
  const mcpCred = tempConfig({
    memoryTools: [
      { id: 'dshmem', transport: 'mcp', url: `http://${username}:${password}@127.0.0.1:1933/mcp` },
    ],
  });
  try {
    for (const { file } of [httpCred, mcpCred]) {
      assert.throws(() => loadConfig(file), (error: unknown) => {
        assert.equal(error instanceof Error, true);
        const message = (error as Error).message;
        assert.match(message, /不能包含 URL 凭据（userinfo）/);
        assert.equal(message.includes(password), false, 'loadConfig 错误不得回显密码');
        assert.equal(message.includes(username), false, 'loadConfig 错误不得回显用户名');
        return true;
      });
    }
  } finally {
    cleanupTempDir(httpCred.dir);
    cleanupTempDir(mcpCred.dir);
  }
});

test('validateMemoryTools：mcp 必须 url/command 二选一且不得给 scoreThreshold', () => {
  assert.throws(
    () => validateMemoryTools([{ id: 'a', transport: 'mcp' }]),
    /transport=mcp 时需提供 url 或 command/,
  );
  assert.throws(
    () => validateMemoryTools([{ id: 'a', transport: 'mcp', url: 'http://x/mcp', command: 'node' }]),
    /不能同时提供 url 和 command/,
  );
  assert.throws(
    () => validateMemoryTools([{
      id: 'a',
      transport: 'mcp',
      url: 'http://x/mcp',
      scoreThreshold: 0.5,
    }]),
    /transport=mcp 时不能提供 scoreThreshold/,
  );
});

test('validateMemoryTools：mcp args 必须是 string[]、env 必须是字符串映射', () => {
  assert.throws(
    () => validateMemoryTools([mcpCommandTool({ args: 'node server.mjs' as unknown as string[] })]),
    /args 需为 string\[\]/,
  );
  assert.throws(
    () => validateMemoryTools([mcpCommandTool({ args: ['node', 1 as unknown as string] })]),
    /args 需为 string\[\]/,
  );
  assert.throws(
    () => validateMemoryTools([mcpCommandTool({ env: 'A=b' as unknown as Record<string, string> })]),
    /env 需为字符串映射/,
  );
  assert.throws(
    () => validateMemoryTools([mcpCommandTool({ env: { A: 1 as unknown as string } })]),
    /env 需为字符串映射/,
  );
});

test('validateMemoryTools：enabled/targetUri/apiKeyEnv/tool 的字符串与布尔规则', () => {
  for (const value of ['yes', 1, null] as unknown[]) {
    assert.throws(
      () => validateMemoryTools([httpTool({ enabled: value as boolean })]),
      /enabled 需为布尔值/,
      String(value),
    );
  }
  assert.throws(() => validateMemoryTools([httpTool({ targetUri: ' ' })]), /targetUri 不能为空/);
  assert.throws(() => validateMemoryTools([httpTool({ apiKeyEnv: '' })]), /apiKeyEnv 不能为空/);
  assert.throws(() => validateMemoryTools([mcpCommandTool({ tool: ' ' })]), /tool 不能为空/);
});

test('validateMemoryTools：scopeMap/headers 必须是非空字符串映射', () => {
  assert.throws(
    () => validateMemoryTools([httpTool({ scopeMap: 'mltrunk=viking://x' as unknown as Record<string, string> })]),
    /scopeMap 需为 project→targetUri 的字符串映射/,
  );
  for (const scopeMap of [{ mltrunk: '' }, { mltrunk: 5 }, { ' ': 'viking://x' }] as unknown[]) {
    assert.throws(
      () => validateMemoryTools([httpTool({ scopeMap: scopeMap as Record<string, string> })]),
      /scopeMap 需为 project→targetUri 的字符串映射/,
      JSON.stringify(scopeMap),
    );
  }
  assert.throws(
    () => validateMemoryTools([httpTool({ headers: 'x' as unknown as Record<string, string> })]),
    /headers 需为字符串映射/,
  );
  assert.throws(
    () => validateMemoryTools([httpTool({ headers: { 'x-test': 1 as unknown as string } })]),
    /headers 需为字符串映射/,
  );
});

test('validateMemoryTools：timeoutMs 边界 50..10000', () => {
  for (const value of [49, 10_001, 800.5]) {
    assert.throws(
      () => validateMemoryTools([httpTool({ timeoutMs: value })]),
      /timeoutMs 需为 50\.\.10000 的整数/,
      String(value),
    );
  }
  assert.equal(validateMemoryTools([httpTool({ timeoutMs: 50 })])[0]?.timeoutMs, 50);
  assert.equal(validateMemoryTools([httpTool({ timeoutMs: 10_000 })])[0]?.timeoutMs, 10_000);
});

test('resolveMemoryTools：federation.maxRefs/perToolLimit/timeoutMs 边界', () => {
  for (const value of [0, 11, 2.5]) {
    assert.throws(
      () => resolveMemoryTools(configWith({ federation: { maxRefs: value } })),
      /federation\.maxRefs 需为 1\.\.10 的整数/,
      `maxRefs=${value}`,
    );
    assert.throws(
      () => resolveMemoryTools(configWith({ federation: { perToolLimit: value } })),
      /federation\.perToolLimit 需为 1\.\.10 的整数/,
      `perToolLimit=${value}`,
    );
  }
  for (const value of [49, 10_001]) {
    assert.throws(
      () => resolveMemoryTools(configWith({ federation: { timeoutMs: value } })),
      /federation\.timeoutMs 需为 50\.\.10000 的整数/,
      String(value),
    );
  }
  assert.equal(resolveMemoryTools(configWith({ federation: { maxRefs: 1 } })).maxRefs, 1);
  assert.equal(resolveMemoryTools(configWith({ federation: { maxRefs: 10 } })).maxRefs, 10);
});

test('validateMemoryTools：quota >= 1、snippetChars 40..2000', () => {
  for (const value of [0, -1, 1.5]) {
    assert.throws(
      () => validateMemoryTools([httpTool({ quota: value })]),
      /quota 需为 >= 1 的整数/,
      String(value),
    );
  }
  assert.equal(validateMemoryTools([httpTool({ quota: 1 })])[0]?.quota, 1);

  for (const value of [39, 2_001]) {
    assert.throws(
      () => validateMemoryTools([httpTool({ snippetChars: value })]),
      /snippetChars 需为 40\.\.2000 的整数/,
      String(value),
    );
  }
  assert.equal(validateMemoryTools([httpTool({ snippetChars: 40 })])[0]?.snippetChars, 40);
  assert.equal(validateMemoryTools([httpTool({ snippetChars: 2_000 })])[0]?.snippetChars, 2_000);
});

test('validateMemoryTools：http scoreThreshold 0..1（数值）', () => {
  assert.equal(validateMemoryTools([httpTool({ scoreThreshold: 0 })])[0]?.scoreThreshold, 0);
  assert.equal(validateMemoryTools([httpTool({ scoreThreshold: 1 })])[0]?.scoreThreshold, 1);
  for (const value of [1.1, -0.1, Number.NaN, '0.5' as unknown as number]) {
    assert.throws(
      () => validateMemoryTools([httpTool({ scoreThreshold: value })]),
      /scoreThreshold 需为 0\.\.1 的数值/,
      String(value),
    );
  }
});

// ---- loadConfig / mergeConfig / initConfig ----

test('loadConfig：合法 memoryTools/federation 加载并派生（sources 行为不变）', () => {
  const { dir, file } = tempConfig({
    memoryTools: [{ id: 'ovmem', transport: 'http', url: 'http://127.0.0.1:1933' }],
    federation: { enabled: true, maxRefs: 2 },
  });
  try {
    const config = loadConfig(file);
    assert.equal(config.memoryTools?.length, 1);
    assert.equal(config.federation?.enabled, true);
    const resolved = resolveMemoryTools(config);
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.maxRefs, 2);
    assert.equal(resolved.perToolLimit, 2);
    assert.equal(resolved.tools[0]?.timeoutMs, 800);
    // 旧 sources 派生不受新键影响。
    assert.equal(resolveSources(config).length, 1);
    assert.equal(resolveSources(config)[0]?.id, 'default');
  } finally {
    cleanupTempDir(dir);
  }
});

test('loadConfig：memoryTools/federation 部分字段与 gateway 缺省合并', () => {
  const { dir, file } = tempConfig({
    federation: { timeoutMs: 1_200 },
    memoryTools: [mcpCommandTool()],
  });
  try {
    const config = loadConfig(file);
    assert.equal(config.gateway.topK, 5);
    assert.equal(config.federation?.timeoutMs, 1_200);
    // federation 其它字段由 resolve 缺省填充，不应落盘成显式键。
    assert.equal('maxRefs' in (config.federation ?? {}), false);
    const resolved = resolveMemoryTools(config);
    assert.equal(resolved.enabled, false);
    assert.equal(resolved.timeoutMs, 1_200);
    assert.equal(resolved.tools[0]?.timeoutMs, 1_200);
  } finally {
    cleanupTempDir(dir);
  }
});

test('loadConfig：非法 memoryTools/federation 一律 fail fast', () => {
  const badTool = tempConfig({ memoryTools: [{ id: 'a', transport: 'http' }] });
  const dupId = tempConfig({
    memoryTools: [
      { id: 'a', transport: 'http', url: 'http://127.0.0.1:1933' },
      { id: 'a', transport: 'http', url: 'http://127.0.0.1:1934' },
    ],
  });
  const badToolsType = tempConfig({ memoryTools: 'not-array' });
  const nullTools = tempConfig({ memoryTools: null });
  const badFederationArray = tempConfig({ federation: [] });
  const badFederationType = tempConfig({ federation: 'on' });
  const badEnabled = tempConfig({ federation: { enabled: 'yes' } });
  const badTimeout = tempConfig({ federation: { timeoutMs: 5 } });
  try {
    assert.throws(() => loadConfig(badTool.file), /url 不能为空/);
    assert.throws(() => loadConfig(dupId.file), /重复 id: a/);
    assert.throws(() => loadConfig(badToolsType.file), /memoryTools 需为数组/);
    assert.throws(() => loadConfig(nullTools.file), /memoryTools 需为数组/);
    assert.throws(() => loadConfig(badFederationArray.file), /federation 需为对象/);
    assert.throws(() => loadConfig(badFederationType.file), /federation 需为对象/);
    assert.throws(() => loadConfig(badEnabled.file), /federation\.enabled 需为布尔值/);
    assert.throws(() => loadConfig(badTimeout.file), /federation\.timeoutMs 需为 50\.\.10000 的整数/);
  } finally {
    for (const { dir } of [
      badTool,
      dupId,
      badToolsType,
      nullTools,
      badFederationArray,
      badFederationType,
      badEnabled,
      badTimeout,
    ]) {
      cleanupTempDir(dir);
    }
  }
});

test('initConfig：新目录落盘 JSON 不含 memoryTools/federation 键', () => {
  const dir = makeTempDir('synaptex-memory-init-');
  try {
    const file = path.join(dir, 'config.json');
    const result = initConfig(file);
    assert.equal(result.created, true);
    const payload = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal('memoryTools' in payload, false);
    assert.equal('federation' in payload, false);
    assert.deepEqual(resolveMemoryTools(loadConfig(file)), {
      enabled: false,
      maxRefs: 3,
      perToolLimit: 3,
      timeoutMs: 800,
      tools: [],
    });
  } finally {
    cleanupTempDir(dir);
  }
});

// ---- 类型兼容：旧响应逐字不变、新字段只在显式提供时出现 ----

test('SearchResponse：旧字段 JSON 序列化逐字不变（不出现 toolRefs/federation）', () => {
  const legacy: SearchResponse = {
    query: 'q',
    results: [{ uri: 'viking://kb/a', heading: 'H', rank: 1, score: 0.9, lexical: 0.5, snippet: 's' }],
    latencyMs: 12,
    degraded: false,
    answer: {
      points: [{ text: 'p', citations: ['viking://kb/a'] }],
      citations: ['viking://kb/a'],
      chars: 1,
      tokensEstimate: 1,
    },
    sources: ['default'],
    partial: false,
  };
  assert.deepEqual(Object.keys(legacy), [
    'query',
    'results',
    'latencyMs',
    'degraded',
    'answer',
    'sources',
    'partial',
  ]);
  assert.equal(
    JSON.stringify(legacy),
    '{"query":"q","results":[{"uri":"viking://kb/a","heading":"H","rank":1,"score":0.9,"lexical":0.5,"snippet":"s"}],"latencyMs":12,"degraded":false,"answer":{"points":[{"text":"p","citations":["viking://kb/a"]}],"citations":["viking://kb/a"],"chars":1,"tokensEstimate":1},"sources":["default"],"partial":false}',
  );
  assert.equal('toolRefs' in legacy, false);
  assert.equal('federation' in legacy, false);
});

test('SearchContext/SearchResponse：federation 可选字段形状（显式提供才出现）', () => {
  const off: SearchContext = { project: 'p1', federation: false };
  const on: SearchContext = { federation: true };
  assert.equal(off.federation, false);
  assert.equal(on.federation, true);

  const ref: ToolRef = {
    toolId: 'ovmem',
    entryId: 'viking://user/default/memories/x.md',
    title: 'x',
    snippet: '# x',
    score: 0.72,
  };
  const response: SearchResponse = {
    query: 'q',
    results: [],
    latencyMs: 1,
    degraded: false,
    toolRefs: [ref],
    federation: { tried: ['ovmem'], degraded: false },
  };
  assert.deepEqual(Object.keys(response), [
    'query',
    'results',
    'latencyMs',
    'degraded',
    'toolRefs',
    'federation',
  ]);
  assert.deepEqual(response.toolRefs, [ref]);
  assert.deepEqual(response.federation, { tried: ['ovmem'], degraded: false });
});

// ---- 超时/中止工具 ----

test('withTimeout：未超时按时返回原值', async () => {
  assert.equal(await withTimeout(Promise.resolve('ok'), 500, 'fast'), 'ok');
});

test('withTimeout：超时抛 TimeoutError（稳定 message + 真实计时）', async () => {
  const started = Date.now();
  const never = new Promise<string>(() => undefined);
  await assert.rejects(withTimeout(never, 60, 'ovmem'), (error: unknown) => {
    assert.equal(error instanceof TimeoutError, true);
    assert.equal(isTimeoutError(error), true);
    const timeout = error as TimeoutError;
    assert.equal(timeout.timeoutMs, 60);
    assert.equal(timeout.label, 'ovmem');
    assert.equal(timeout.code, 'ETIMEDOUT');
    assert.equal(timeout.message, 'timeout after 60ms (ovmem)');
    return true;
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 50 && elapsed < 800, `超时应在预期区间返回，实际 ${elapsed}ms`);
});

test('withAbortTimeout：超时真正 abort 内部 signal 且拒绝 TimeoutError', async () => {
  let seen: AbortSignal | undefined;
  const work = (signal: AbortSignal): Promise<string> => new Promise<string>((_resolve, reject) => {
    seen = signal;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  await assert.rejects(withAbortTimeout(work, 60, 'ovmem'), /timeout after 60ms \(ovmem\)/);
  assert.equal(seen?.aborted, true, '超时后内部 signal 必须处于 aborted 状态');
  assert.equal(isTimeoutError(seen?.reason), true, 'abort 原因应为 TimeoutError');
});

test('withAbortTimeout：外部 signal 中止会中止内部工作并透传原因', async () => {
  const external = new AbortController();
  const work = (signal: AbortSignal): Promise<string> => new Promise<string>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const pending = withAbortTimeout(work, 5_000, 'ovmem', { signal: external.signal });
  external.abort(new Error('caller aborted'));
  await assert.rejects(pending, /caller aborted/);
});

test('withAbortTimeout：外部 signal 已中止时立即拒绝（不等待）', async () => {
  const external = new AbortController();
  external.abort(new Error('pre-aborted'));
  await assert.rejects(
    withAbortTimeout(() => Promise.resolve('x'), 5_000, 'ovmem', { signal: external.signal }),
    /pre-aborted/,
  );
});

test('withTimeout/withAbortTimeout：非法 timeoutMs 拒绝 RangeError', async () => {
  await assert.rejects(withTimeout(Promise.resolve(1), 0, 'x'), RangeError);
  await assert.rejects(withTimeout(Promise.resolve(1), Number.NaN, 'x'), RangeError);
  await assert.rejects(withAbortTimeout(() => Promise.resolve(1), -5, 'x'), RangeError);
});

test('isTimeoutError/isAbortError：识别真实错误形态', () => {
  assert.equal(isTimeoutError(Object.assign(new Error('x'), { name: 'TimeoutError' })), true);
  assert.equal(isTimeoutError(new Error('x')), false);
  assert.equal(isAbortError(new DOMException('aborted', 'AbortError')), true);
  assert.equal(isAbortError(Object.assign(new Error('x'), { name: 'AbortError' })), true);
  assert.equal(isAbortError(new Error('x')), false);
  assert.equal(isAbortError(undefined), false);
});
