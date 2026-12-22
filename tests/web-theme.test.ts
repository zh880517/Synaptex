import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import vm from 'node:vm';
import { WORKSPACE_ROOT } from './helpers/tmp.js';

const read = (name: string) => readFileSync(path.join(WORKSPACE_ROOT, 'web', name), 'utf8');
const script = read('theme.js');
const key = 'synaptex.theme';

function page(saved: string | null, dark: boolean, blocked = false) {
  const events: Record<string, (event?: { key: string | null }) => void> = {};
  const on = (name: string, callback: () => void) => { events[name] = callback; };
  const system = { matches: dark, addEventListener: on };
  const dataset = { theme: '' };
  const writes: string[][] = [];
  const radios = ['light', 'dark'].map(value => ({
    value, checked: false,
    addEventListener: (name: string, fn: () => void) => on(value + name, fn),
  }));
  const storage = {
    getItem(name: string) {
      if (blocked) throw new Error('storage disabled');
      return name === key ? saved : null;
    },
    setItem(name: string, value: string) {
      if (blocked) throw new Error('storage disabled');
      writes.push([name, value]);
      saved = value;
    },
  };
  let ready = false;
  vm.runInNewContext(script, {
    window: { matchMedia: () => system, addEventListener: on, localStorage: storage },
    document: {
      documentElement: { dataset }, addEventListener: on,
      querySelectorAll: (selector: string) => {
        assert.equal(selector, 'input[name="syn-theme"]');
        return ready ? radios : [];
      },
    },
  });
  const initial = dataset.theme;
  ready = true;
  events.DOMContentLoaded!();
  return {
    initial, dataset, writes, events,
    checked: () => radios.filter(input => input.checked).map(input => input.value),
    systemChange(next: boolean) { system.matches = next; events.change!(); },
    otherTab(next: string | null) { saved = next; events.storage!({ key: next === null ? null : key }); },
  };
}

it('主题切换在原设置弹框内，两种配色使用同名原生单选项', () => {
  const dialog = /<dialog id="settings-dialog"[\s\S]*?<\/dialog>/.exec(read('settings.html'))?.[0] ?? '';
  assert.match(dialog, /role="radiogroup" aria-label="页面主题"/);
  assert.deepEqual([...dialog.matchAll(/type="radio" name="syn-theme" value="(\w+)"/g)].map(m => m[1]), ['light', 'dark']);
  assert.match(dialog, />Light<\/span>/);
  assert.match(dialog, />Dark<\/span>/);
});

it('Light 和 Dark 的界面色、图标和阴影保持中性灰阶，状态提示单独配色', () => {
  const css = read('console.css').replace(/^\s*--(?:ok|warn|danger)(?:-soft)?:.*$/gm, '');
  const colors = [...(css + read('mark.svg')).matchAll(/#([a-f0-9]{3,8})\b/gi)];
  assert.ok(colors.length > 0);
  for (const [, hex] of colors) {
    const channel = hex!.length <= 4 ? 1 : 2;
    const red = hex!.slice(0, channel);
    assert.equal(hex!.slice(0, 3 * channel), red.repeat(3), `非灰阶颜色 #${hex}`);
  }
});

it('首次绘制跟随系统，未知偏好不写回，系统变化同步单选项', () => {
  for (const value of [null, 'invalid']) {
    const p = page(value, true);
    assert.equal(p.initial, 'dark');
    p.systemChange(false);
    assert.equal(p.dataset.theme, 'light');
    assert.deepEqual(p.checked(), ['light']);
    assert.deepEqual(p.writes, []);
  }
});

it('显式主题优先于系统，点击只保存一种颜色枚举，跨标签同步不重复写入', () => {
  const p = page('light', true);
  assert.equal(p.initial, 'light');
  p.events.darkclick!();
  p.systemChange(false);
  assert.deepEqual(p.checked(), ['dark']);
  p.otherTab('light');
  assert.equal(p.dataset.theme, 'light');
  p.systemChange(true);
  assert.deepEqual(p.checked(), ['light']);
  p.otherTab(null);
  assert.deepEqual(p.checked(), ['dark']);
  assert.deepEqual(p.writes, [[key, 'dark']]);
});

it('浏览器禁用持久化时仍可在本页切换', () => {
  const p = page(null, true, true);
  p.events.lightclick!();
  assert.equal(p.dataset.theme, 'light');
  assert.deepEqual(p.checked(), ['light']);
  assert.deepEqual(p.writes, []);
});
