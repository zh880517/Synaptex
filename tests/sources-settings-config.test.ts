/**
 * T4 C 系列：源配置在**配置层**的校验（F-6 闭合 + 回归）。
 *
 * 口径：`config.ts` 是唯一校验入口（`loadConfig` 启动期与 settings 写路径都走它），因此
 * 「多源 baseUrl 含 userinfo」必须在 `parseConfig` / `validateSources` / `loadConfig` 三层都被拒绝，
 * 且错误消息**不回显**凭据明文（只给半脱敏 `协议//***@host`）。
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ConfigValidationError,
  loadConfig,
  parseConfig,
  resolveDefaultProject,
  resolveSources,
  validateSources,
} from '../src/config.js';
import type { KbSourceConfig } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const USER = 'alice';
const PASS = 's3cr3t-token-9f2c';

function source(overrides: Partial<KbSourceConfig> = {}): KbSourceConfig {
  return {
    id: 'sa',
    baseUrl: 'http://127.0.0.1:1933',
    kbUri: 'viking://kb/a',
    project: 'mltrunk',
    scope: 'project',
    enabled: true,
    ...overrides,
  };
}

/** 断言错误是 ConfigValidationError，且 path/消息符合预期、不含凭据明文。 */
function assertRejected(run: () => unknown, expectedPath: string): ConfigValidationError {
  let caught: unknown;
  try {
    run();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof ConfigValidationError, `应抛 ConfigValidationError，实际: ${String(caught)}`);
  const failure = caught as ConfigValidationError;
  assert.equal(failure.path, expectedPath, `path 应指向 ${expectedPath}，实际: ${String(failure.path)}（${failure.message}）`);
  assert.ok(failure.message.includes('***'), `消息应含半脱敏标记：${failure.message}`);
  assert.equal(failure.message.includes(USER), false, `消息不得回显用户名：${failure.message}`);
  assert.equal(failure.message.includes(PASS), false, `消息不得回显密码：${failure.message}`);
  return failure;
}

describe('F-6：多源 baseUrl 禁止 userinfo 凭据', () => {
  it('C1 parseConfig 拒绝 sources[0].baseUrl 含 userinfo（path 字段级、消息不回显凭据）', () => {
    assertRejected(
      () => parseConfig({
        sources: [{ ...source(), baseUrl: `http://${USER}:${PASS}@127.0.0.1:1933` }],
      }),
      'sources[0].baseUrl',
    );
  });

  it('C2 loadConfig 对含 userinfo sources 的临时 config.json fail fast', () => {
    const dir = makeTempDir('t4-cfg-load-');
    try {
      const file = path.join(dir, 'config.json');
      writeFileSync(file, JSON.stringify({
        sources: [
          { ...source(), baseUrl: `http://${USER}:${PASS}@127.0.0.1:1933` },
        ],
      }), 'utf8');
      assertRejected(() => loadConfig(file), 'sources[0].baseUrl');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('C3 validateSources 直接调用同样拒绝（config 层唯一入口）', () => {
    assertRejected(
      () => validateSources([source({ baseUrl: `http://${USER}:${PASS}@h:1` })]),
      'sources[0].baseUrl',
    );
  });

  it('C4 只有 username（http://u@h:1）也拒绝', () => {
    assertRejected(() => validateSources([source({ baseUrl: `http://${USER}@127.0.0.1:1933` })]), 'sources[0].baseUrl');
  });

  it('C5 无 userinfo 的多源配置通过（回归）', () => {
    const config = parseConfig({
      sources: [
        source(),
        source({ id: 'sb', baseUrl: 'http://127.0.0.1:1934', kbUri: 'viking://kb/b', project: 'p2', scope: 'global' }),
      ],
    });
    const sources = resolveSources(config);
    assert.deepEqual(sources.map((entry) => entry.id), ['sa', 'sb']);
    assert.equal(sources[0]?.baseUrl, 'http://127.0.0.1:1933');
  });

  it('C6 sources: [] 仍派生单源（旧配置兼容）', () => {
    const config = parseConfig({ sources: [], openviking: { baseUrl: 'http://h:1', kbUri: 'viking://kb/x', project: 'p9' } });
    const sources = resolveSources(config);
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.id, 'default');
    assert.equal(sources[0]?.project, 'p9');
    assert.equal(sources[0]?.scope, 'project');
    assert.equal(sources[0]?.enabled, true);
  });

  it('C7 多源 3 条合法配置 + 显式 defaultProject → resolveDefaultProject 命中', () => {
    const config = parseConfig({
      sources: [
        source({ id: 'sa', project: 'p1' }),
        source({ id: 'sb', kbUri: 'viking://kb/b', project: 'p2' }),
        source({ id: 'sg', kbUri: 'viking://kb/g', project: 'p3', scope: 'global' }),
      ],
      defaultProject: 'p2',
    });
    const resolved = resolveDefaultProject(config, resolveSources(config));
    assert.equal(resolved.project, 'p2');
    assert.equal(resolved.warning, undefined);
  });

  it('C8 旧单源 openviking.baseUrl 含 userinfo 仍拒绝（T2 行为不变）', () => {
    assertRejected(
      () => parseConfig({ openviking: { baseUrl: `http://${USER}:${PASS}@h:1`, kbUri: 'viking://kb/a', project: 'p' } }),
      'openviking.baseUrl',
    );
  });

  it('C9 sources[i] 的 id/kbUri/project 空值仍报旧文案（防 F-6 改动误伤）', () => {
    const cases: ReadonlyArray<{ entry: Record<string, unknown>; path: string }> = [
      { entry: { ...source(), id: '' }, path: 'sources[0].id' },
      { entry: { ...source(), id: '   ' }, path: 'sources[0].id' },
      { entry: { ...source(), kbUri: '' }, path: 'sources[0].kbUri' },
      { entry: { ...source(), project: '' }, path: 'sources[0].project' },
    ];
    for (const { entry, path: expected } of cases) {
      let caught: unknown;
      try {
        parseConfig({ sources: [entry] });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof ConfigValidationError, `${expected} 应被拒绝`);
      assert.equal((caught as ConfigValidationError).path, expected);
      assert.match((caught as ConfigValidationError).message, /不能为空/);
    }
  });
});
