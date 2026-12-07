/**
 * T3 思考强度目录与映射（`src/settings/llm-catalog.ts`）。
 *
 * 断言口径：真实返回值（目录命中/回退、auto 省略、非法档位错误字段），
 * 不 mock、不碰磁盘。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SettingsError } from '../src/settings/index.js';
import {
  BUILTIN_MODEL_CATALOG,
  EFFORT_WIRE_VALUES,
  FALLBACK_EFFORTS,
  availableEfforts,
  modelCapability,
  resolveEffort,
  resolveEffortWithin,
  supportsReasoning,
} from '../src/settings/llm-catalog.js';
import type { ModelCapability } from '../src/settings/llm-catalog.js';

describe('llm-catalog：内置模型目录', () => {
  it('deepseek-flash 命中目录，档位为 off/low/medium/high', () => {
    const capability = modelCapability('deepseek-flash');
    assert.deepEqual([...capability.efforts], ['off', 'low', 'medium', 'high']);
    assert.equal(capability.source, 'catalog');
    assert.equal(capability.model, 'deepseek-flash');
    assert.equal(supportsReasoning('deepseek-flash'), true);
  });

  it('未知模型退回固定枚举，source=fallback', () => {
    const capability = modelCapability('some-unlisted-model');
    assert.deepEqual([...capability.efforts], [...FALLBACK_EFFORTS]);
    assert.equal(capability.source, 'fallback');
    assert.deepEqual([...FALLBACK_EFFORTS], ['off', 'low', 'medium', 'high']);
    assert.equal(supportsReasoning('some-unlisted-model'), true);
  });

  it('内置目录里每项都至少有一个非 off 档位（否则应渲染 reasoningEfforts: false）', () => {
    for (const entry of BUILTIN_MODEL_CATALOG) {
      assert.ok(entry.efforts.length > 0, `${entry.model} 的档位不能为空`);
      assert.ok(
        entry.efforts.some((effort) => effort !== 'off'),
        `${entry.model} 应至少有一个非 off 档位（否则应改为单列 false）`,
      );
    }
  });
});

describe('llm-catalog：档位解析', () => {
  it('auto → undefined（省略字段，不是 off）', () => {
    assert.equal(resolveEffort('deepseek-flash', 'auto'), undefined);
    assert.equal(resolveEffort('some-unlisted-model', 'auto'), undefined);
  });

  it('显式合法档位原样返回（目录命中与 fallback 都允许）', () => {
    assert.equal(resolveEffort('deepseek-flash', 'high'), 'high');
    assert.equal(resolveEffort('deepseek-flash', 'off'), 'off');
    assert.equal(resolveEffort('some-unlisted-model', 'medium'), 'medium');
  });

  it('非法档位抛 EINVALID，字段路径与可选档位列表正确', () => {
    const onlyOff: ModelCapability = { model: 'lfm-embed', efforts: ['off'], source: 'catalog' };
    assert.throws(
      () => resolveEffortWithin(onlyOff, 'low'),
      (err: unknown) => {
        assert.ok(err instanceof SettingsError, '应为 SettingsError');
        assert.equal(err.code, 'EINVALID');
        assert.equal(err.fields.length, 1);
        assert.equal(err.fields[0]?.path, 'llm.reasoningEffort');
        assert.deepEqual(err.details.availableReasoningEfforts, ['off']);
        assert.equal(err.details.model, 'lfm-embed');
        // 消息里给出可选档位与 auto（页面直接展示）。
        assert.match(err.message, /auto\/off/);
        return true;
      },
    );
  });

  it('availableEfforts 不含 auto（页面自行追加 auto 项）', () => {
    const efforts = availableEfforts('deepseek-flash');
    assert.deepEqual([...efforts], ['off', 'low', 'medium', 'high']);
    assert.equal(efforts.includes('auto' as never), false);
  });
});

describe('llm-catalog：线上拼写映射', () => {
  it('off → null（声明支持但不发送 reasoning 参数），其余同名', () => {
    assert.equal(EFFORT_WIRE_VALUES.off, null);
    assert.equal(EFFORT_WIRE_VALUES.low, 'low');
    assert.equal(EFFORT_WIRE_VALUES.medium, 'medium');
    assert.equal(EFFORT_WIRE_VALUES.high, 'high');
  });

  it('键顺序稳定（off/low/medium/high，供 YAML 渲染逐行锁死）', () => {
    assert.deepEqual(Object.keys(EFFORT_WIRE_VALUES), ['off', 'low', 'medium', 'high']);
  });
});
