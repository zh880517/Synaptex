/**
 * T3 Important 回归（I-8）：`isStrictlyInside` 只有**一份**实现（E9）。
 *
 * 修复前 `src/settings/service.ts` 与 `src/settings/llm-secret-store.ts` 各有一份逐字实现（8 行）；
 * 现统一从 `src/settings/config-store.ts` 导入。本文件同时锁行为与"单点"结构。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { isStrictlyInside } from '../src/settings/index.js';
import { createDpapiSecretStore } from '../src/settings/llm-secret-store.js';
import { createSettingsService } from '../src/settings/service.js';
import { SettingsError } from '../src/settings/index.js';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

const ROOT = path.join(WORKSPACE_ROOT, '.tmp', 'path-guard-root');
const SELF_FILE = path.join(ROOT, 'config.json');

describe('I-8：isStrictlyInside 单一实现', () => {
  it('行为：严格位于 root 之下才为 true（root 本身/.. 逃逸/异盘均为 false）', () => {
    assert.equal(isStrictlyInside(ROOT, path.join(ROOT, 'config.json')), true);
    assert.equal(isStrictlyInside(ROOT, path.join(ROOT, 'nested', 'file.bin')), true);
    assert.equal(isStrictlyInside(ROOT, ROOT), false, 'root 本身不算"严格位于之下"');
    assert.equal(isStrictlyInside(ROOT, path.join(ROOT, '..', 'escape.json')), false);
    assert.equal(isStrictlyInside(ROOT, path.join(ROOT, 'a', '..', '..', 'escape.json')), false);
    assert.equal(isStrictlyInside(ROOT, path.resolve(ROOT, '..', 'sibling')), false);
    // 异盘（Windows）路径：path.relative 返回绝对路径 → false。
    const otherDrive = `${path.parse(ROOT).root === 'C:\\' ? 'D:' : 'C:'}${path.sep}somewhere`;
    assert.equal(isStrictlyInside(ROOT, otherDrive), false);
  });

  it('结构：只有 config-store.ts 定义；service.ts / llm-secret-store.ts 都 import 它', () => {
    const countDefinitions = (file: string): number => {
      const text = readFileSync(path.join(WORKSPACE_ROOT, 'src', 'settings', file), 'utf8');
      return (text.match(/function isStrictlyInside\(/g) ?? []).length;
    };
    assert.equal(countDefinitions('config-store.ts'), 1, '唯一实现应在 config-store.ts');
    assert.equal(countDefinitions('service.ts'), 0, 'service.ts 不得再复制一份');
    assert.equal(countDefinitions('llm-secret-store.ts'), 0, 'llm-secret-store.ts 不得再复制一份');

    const service = readFileSync(path.join(WORKSPACE_ROOT, 'src', 'settings', 'service.ts'), 'utf8');
    const secretStore = readFileSync(path.join(WORKSPACE_ROOT, 'src', 'settings', 'llm-secret-store.ts'), 'utf8');
    assert.match(service, /isStrictlyInside,?[\s\S]{0,200}from '\.\/config-store\.js'/);
    assert.match(secretStore, /isStrictlyInside,?[\s\S]{0,200}from '\.\/config-store\.js'/);
  });

  it('路径守卫仍生效：越界的 config.json / 密钥文件一律拒绝', () => {
    // createSettingsService：configPath 必须严格位于 dataDir 之下。
    assert.throws(
      () => createSettingsService({
        configPath: path.join(ROOT, '..', 'config.json'),
        dataDir: ROOT,
        components: { current: () => ({ tag: 'x' }), swap: () => undefined },
        build: () => ({ tag: 'y' }),
        dispose: () => undefined,
      }),
      (err: unknown) => {
        assert.ok(err instanceof SettingsError);
        assert.equal(err.code, 'EINVALID');
        return true;
      },
    );
    // DPAPI store：密钥文件必须严格位于 dataDir 之下。
    assert.throws(
      () => createDpapiSecretStore({ dataDir: ROOT, file: path.join(ROOT, '..', 'llm.bin') }),
      /密钥文件必须位于数据目录之下/,
    );
    assert.equal(isStrictlyInside(ROOT, SELF_FILE), true);
  });
});
