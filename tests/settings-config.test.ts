/**
 * 配置模型与校验入口测试：reasoningEffort 默认/值域、单一校验入口、旧配置兼容、
 * fail-fast 文案不回退、未知字段保留、明文密钥守卫、字段级 path。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  ConfigValidationError,
  REASONING_EFFORTS,
  defaultConfig,
  initConfig,
  loadConfig,
  parseConfig,
  saveConfig,
} from '../src/config.js';
import { findSecretFields, readConfigSnapshot, serializeConfig } from '../src/settings/index.js';
import type { AppConfig } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { faultyFs } from './helpers/settings-fs.js';

function writeRaw(dir: string, raw: unknown): string {
  const file = path.join(dir, 'config.json');
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  return file;
}

function assertConfigError(fn: () => unknown, pattern: RegExp, expectedPath?: string): ConfigValidationError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.equal(caught instanceof ConfigValidationError, true, `应抛 ConfigValidationError，实际: ${String(caught)}`);
  const error = caught as ConfigValidationError;
  assert.match(error.message, pattern);
  if (expectedPath !== undefined) assert.equal(error.path, expectedPath);
  return error;
}

test('defaultConfig：llm.reasoningEffort 默认 auto', () => {
  assert.equal(defaultConfig().llm?.reasoningEffort, 'auto');
  assert.deepEqual([...REASONING_EFFORTS], ['auto', 'off', 'low', 'medium', 'high']);
});

test('loadConfig：旧配置（无 reasoningEffort）加载得 auto', () => {
  const dir = makeTempDir('settings-config-legacy-llm-');
  try {
    const file = writeRaw(dir, {
      llm: {
        baseUrl: 'https://llm.example/v1',
        model: 'deepseek-flash',
        apiKeyEnv: 'LITLLM_API_KEY',
        api: 'chat-completions',
      },
    });
    assert.equal(loadConfig(file).llm?.reasoningEffort, 'auto');
  } finally {
    cleanupTempDir(dir);
  }
});

test('loadConfig：5 个合法档位原值保留', () => {
  const dir = makeTempDir('settings-config-effort-legal-');
  try {
    for (const effort of REASONING_EFFORTS) {
      const file = writeRaw(dir, { llm: { reasoningEffort: effort } });
      assert.equal(loadConfig(file).llm?.reasoningEffort, effort, `档位 ${effort} 应保留`);
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('loadConfig：非法 reasoningEffort 抛 ConfigValidationError，path 正确且消息含可选档位', () => {
  const dir = makeTempDir('settings-config-effort-illegal-');
  try {
    const file = writeRaw(dir, { llm: { reasoningEffort: 'max' } });
    const error = assertConfigError(
      () => loadConfig(file),
      /llm\.reasoningEffort 需为 auto\/off\/low\/medium\/high 之一/,
      'llm.reasoningEffort',
    );
    for (const effort of REASONING_EFFORTS) assert.match(error.message, new RegExp(effort));
  } finally {
    cleanupTempDir(dir);
  }
});

test('parseConfig 与 loadConfig 对同一内容 deepEqual（单一校验入口）', () => {
  const dir = makeTempDir('settings-config-single-entry-');
  try {
    const raw = {
      openviking: { project: 'mltrunk' },
      gateway: { topK: 7 },
      answer: { mode: 'deep', verifyCitations: true },
      llm: { reasoningEffort: 'high' },
    };
    const file = writeRaw(dir, raw);
    assert.deepEqual(parseConfig(raw), loadConfig(file));
  } finally {
    cleanupTempDir(dir);
  }
});

test('saveConfig：走原子写（1 次 tmp open + 1 次 rename），内容 = serializeConfig', () => {
  const dir = makeTempDir('settings-config-save-atomic-');
  try {
    const file = path.join(dir, 'config.json');
    const config: AppConfig = defaultConfig();
    const fs = faultyFs({});
    saveConfig(config, file, { fs });
    assert.equal(fs.callCount('rename'), 1, '必须经 rename 原子替换');
    // 非 Windows 还会 open 目录做 fsync（best-effort）；Windows 跳过目录 fsync（实测 EPERM）。
    assert.equal(fs.callCount('open'), process.platform === 'win32' ? 1 : 2);
    assert.equal(readFileSync(file, 'utf8'), serializeConfig(config));
    assert.equal(existsSync(file), true);
  } finally {
    cleanupTempDir(dir);
  }
});

test('initConfig：新文件含 reasoningEffort=auto、无备份；再次调用 created=false 且字节不变', () => {
  const dir = makeTempDir('settings-config-init-');
  try {
    const file = path.join(dir, 'config.json');
    const first = initConfig(file);
    assert.deepEqual(first, { created: true, path: file });
    const text = readFileSync(file, 'utf8');
    const payload = JSON.parse(text) as { llm?: { reasoningEffort?: string } };
    assert.equal(payload.llm?.reasoningEffort, 'auto');
    assert.match(text, /"reasoningEffort": "auto"/);
    assert.deepEqual(readdirSync(dir), ['config.json'], '首次创建不得产生备份/临时文件');
    const second = initConfig(file);
    assert.deepEqual(second, { created: false, path: file });
    assert.equal(readFileSync(file, 'utf8'), text, '已存在时不得改动字节');
  } finally {
    cleanupTempDir(dir);
  }
});

test('initConfig：payload 不含 citationCheck/memoryTools/federation（旧语义）', () => {
  const dir = makeTempDir('settings-config-init-payload-');
  try {
    const file = path.join(dir, 'config.json');
    initConfig(file);
    const payload = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal('citationCheck' in ((payload.answer ?? {}) as Record<string, unknown>), false);
    assert.equal('memoryTools' in payload, false);
    assert.equal('federation' in payload, false);
    assert.equal('sources' in payload, false);
    assert.equal('defaultProject' in payload, false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('旧 7 段 + 未知键：加载不丢字段，raw 快照原样保留未知键', () => {
  const dir = makeTempDir('settings-config-golden-');
  try {
    const raw = {
      openviking: { baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1' },
      sources: [
        { id: 'a', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/a', project: 'p1', scope: 'project', enabled: true },
        { id: 'g', baseUrl: 'http://127.0.0.1:1933', kbUri: 'viking://kb/g', project: 'global', scope: 'global', enabled: true },
      ],
      defaultProject: 'p1',
      gateway: { topK: 9, globalWeight: 0.8 },
      answer: { mode: 'fast', verifyCitations: true },
      memoryTools: [{ id: 'ovmem', transport: 'http', url: 'http://127.0.0.1:1933' }],
      federation: { enabled: true, maxRefs: 4 },
      experimental: { x: 1 },
      llm: { baseUrl: 'https://llm.example/v1', model: 'm', apiKeyEnv: 'K', api: 'chat-completions', reasoningEffort: 'low' },
    };
    const file = writeRaw(dir, raw);
    const config = loadConfig(file);
    assert.deepEqual(config.openviking, raw.openviking);
    assert.deepEqual(config.sources, raw.sources);
    assert.equal(config.defaultProject, 'p1');
    assert.equal(config.gateway.topK, 9);
    assert.equal(config.answer?.mode, 'fast');
    assert.equal(config.answer?.citationCheck, 'strict', 'verifyCitations=true 兼容映射仍为 strict');
    assert.deepEqual(config.memoryTools, raw.memoryTools);
    assert.deepEqual(config.federation, raw.federation);
    assert.equal(config.llm?.reasoningEffort, 'low');

    const snapshot = readConfigSnapshot(file);
    assert.deepEqual(snapshot.raw, raw, 'raw 快照必须原样保留未知顶层键');
    assert.deepEqual(snapshot.invalid, []);
    assert.deepEqual(snapshot.config, config);
    assert.equal(snapshot.source, 'file');
    assert.equal(snapshot.exists, true);
  } finally {
    cleanupTempDir(dir);
  }
});

test('loadConfig：既有 fail-fast 文案逐字不回退（sources/defaultProject/memoryTools/federation）', () => {
  const dir = makeTempDir('settings-config-fail-fast-');
  try {
    const cases: { raw: Record<string, unknown>; pattern: RegExp }[] = [
      { raw: { sources: 'not-array' }, pattern: /配置 sources 需为数组/ },
      { raw: { sources: null }, pattern: /配置 sources 需为数组/ },
      {
        raw: { sources: [{ id: 'a', baseUrl: 'http://h', kbUri: 'k', project: 'p', scope: 'bad', enabled: true }] },
        pattern: /scope 需为 project\/global/,
      },
      {
        raw: {
          sources: [
            { id: 'a', baseUrl: 'http://h', kbUri: 'k', project: 'p', scope: 'project', enabled: true },
            { id: 'a', baseUrl: 'http://h2', kbUri: 'k2', project: 'p', scope: 'project', enabled: true },
          ],
        },
        pattern: /重复 id: a/,
      },
      {
        raw: {
          sources: [{ id: 'a', baseUrl: 'http://h', kbUri: 'k', project: 'p', scope: 'project', enabled: null }],
        },
        pattern: /enabled 需为布尔值/,
      },
      { raw: { defaultProject: 123 }, pattern: /配置 defaultProject 需为字符串/ },
      {
        raw: {
          sources: [{ id: 'a', baseUrl: 'http://h', kbUri: 'k', project: 'p', scope: 'project', enabled: true }],
          defaultProject: 'nope',
        },
        pattern: /不匹配任何 enabled project source/,
      },
      { raw: { memoryTools: 'x' }, pattern: /配置 memoryTools 需为数组/ },
      { raw: { federation: [] }, pattern: /配置 federation 需为对象/ },
      { raw: { federation: { enabled: 'yes' } }, pattern: /federation\.enabled 需为布尔值/ },
      { raw: { federation: { timeoutMs: 5 } }, pattern: /federation\.timeoutMs 需为 50\.\.10000 的整数/ },
    ];
    for (const item of cases) {
      const file = writeRaw(dir, item.raw);
      assertConfigError(() => loadConfig(file), item.pattern);
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('llm 校验收紧：api/model/baseUrl 非法拒绝，且错误不泄漏 URL 凭据原文', () => {
  const dir = makeTempDir('settings-config-llm-invalid-');
  try {
    const badApi = writeRaw(dir, { llm: { api: 'responses' } });
    assertConfigError(() => loadConfig(badApi), /llm\.api 需为 chat-completions/, 'llm.api');

    const badModel = writeRaw(dir, { llm: { model: '   ' } });
    assertConfigError(() => loadConfig(badModel), /llm\.model 不能为空/, 'llm.model');

    const badKeyEnv = writeRaw(dir, { llm: { apiKeyEnv: '' } });
    assertConfigError(() => loadConfig(badKeyEnv), /llm\.apiKeyEnv 不能为空/, 'llm.apiKeyEnv');

    const credentialUrl = writeRaw(dir, {
      llm: { baseUrl: 'http://alice:s3cr3t@llm.example/v1' },
    });
    const error = assertConfigError(
      () => loadConfig(credentialUrl),
      /不能包含 URL 凭据/,
      'llm.baseUrl',
    );
    assert.match(error.message, /\*\*\*/);
    assert.equal(error.message.includes('alice'), false, '不得回显用户名');
    assert.equal(error.message.includes('s3cr3t'), false, '不得回显密码');
  } finally {
    cleanupTempDir(dir);
  }
});

test('findSecretFields：拦密钥槽位，不拦合法 memoryTools headers/env', () => {
  assert.equal(findSecretFields({ apiKey: 'sk-1' }), 'apiKey');
  assert.equal(findSecretFields({ llm: { apiKey: 'sk-1' } }), 'llm.apiKey');
  assert.equal(findSecretFields({ openviking: { token: 't' } }), 'openviking.token');
  assert.equal(findSecretFields({ llm: { apiKey: '' } }), undefined, '空值不算明文密钥');
  assert.equal(
    findSecretFields({
      memoryTools: [{ id: 'a', headers: { Authorization: 'Bearer x' }, env: { TOKEN: 'y' } }],
    }),
    undefined,
    'memoryTools[*].headers/env 是合法鉴权能力，不应拦',
  );
  assert.equal(
    findSecretFields({ memoryTools: [{ id: 'a', apiKey: 'leaked' }] }),
    'memoryTools[0].apiKey',
    '密钥槽位在 memoryTools 元素上仍应拦',
  );
});

test('错误不泄值：memoryTools.url 的 userinfo 只以半脱敏形式出现', () => {
  const dir = makeTempDir('settings-config-no-leak-');
  try {
    const file = writeRaw(dir, {
      memoryTools: [{ id: 'm', transport: 'http', url: 'http://bob:hunter2@127.0.0.1:1933/find' }],
    });
    const error = assertConfigError(() => loadConfig(file), /不能包含 URL 凭据/, 'memoryTools[0].url');
    assert.match(error.message, /\*\*\*@127\.0\.0\.1:1933\/find/, '只保留半脱敏 URL 形态');
    assert.equal(error.message.includes('bob'), false, '不得回显用户名');
    assert.equal(error.message.includes('hunter2'), false, '不得回显密码');
  } finally {
    cleanupTempDir(dir);
  }
});

test('parseConfig：非对象 JSON（null/数组/字符串/数字）→ ConfigValidationError', () => {
  // M-5：HEAD 对 [] 会静默返回默认配置；新实现 fail-fast（审查列为行为变更，需在文档登记）。
  for (const raw of [null, [], ['x'], 'x', 5, true]) {
    assertConfigError(() => parseConfig(raw), /配置需为 JSON 对象/);
  }
});

test('ConfigValidationError.path：嵌套 sources[1].scope 与 memoryTools[0].id 精确', () => {
  const dir = makeTempDir('settings-config-paths-');
  try {
    const badScope = writeRaw(dir, {
      sources: [
        { id: 'a', baseUrl: 'http://h', kbUri: 'k', project: 'p', scope: 'project', enabled: true },
        { id: 'b', baseUrl: 'http://h2', kbUri: 'k2', project: 'p', scope: 'bad', enabled: true },
      ],
    });
    assertConfigError(() => loadConfig(badScope), /scope 需为 project\/global/, 'sources[1].scope');

    const badTool = writeRaw(dir, { memoryTools: [{ id: '', transport: 'http', url: 'http://h' }] });
    assertConfigError(() => loadConfig(badTool), /memoryTools\[0\]\.id 不能为空/, 'memoryTools[0].id');
  } finally {
    cleanupTempDir(dir);
  }
});
