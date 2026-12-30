/**
 * T2 · 设置页“工作区”分区（plan.md §3.8 / 测试清单 T2）。
 * 静态锁 + vm 纯函数 + 真实页面 GET /settings。
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import vm from 'node:vm';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';
import { readWeb } from './helpers/web.js';

const gateway: GatewayRunner = {
  async search(query): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

function extractFunctionSource(js: string, name: string): string {
  let start = js.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `console.js 缺少 ${name}`);
  // async 函数的源码必须带 `async` 关键字，否则 vm 里 await 语法非法。
  if (start >= 6 && js.slice(start - 6, start) === 'async ') start -= 6;
  let depth = 0;
  let index = js.indexOf('{', start);
  const bodyStart = index;
  for (; index < js.length; index += 1) {
    if (js[index] === '{') depth += 1;
    else if (js[index] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  assert.ok(index > bodyStart && depth === 0, `${name} 的函数体没有正确闭合`);
  return js.slice(start, index + 1);
}

function workspacePanel(): string {
  const html = readWeb('settings.html');
  const start = html.indexOf('<section id="workspaces"');
  const end = html.indexOf('</section>', start);
  assert.ok(start > 0 && end > start, '缺少 workspaces 区块或位置不在 sources 与 memory 之间');
  return html.slice(start, end);
}

describe('T2 概览工作区映射（静态锁）', () => {
  it('panel/字段/按钮 id 齐全，位于 #sources 与 #memory 之间，展开按钮与面板关联', () => {
    const html = readWeb('settings.html');
    const sources = html.indexOf('id="sources"');
    const workspaces = html.indexOf('id="workspaces"');
    const memory = html.indexOf('id="memory"');
    assert.ok(sources > 0 && workspaces > sources && workspaces < memory, '顺序必须为 sources → workspaces → memory');
    assert.match(html, /<button[^>]*id="open-workspaces"[^>]*aria-controls="workspaces"[^>]*aria-expanded="false"/);
    assert.match(html, /<section id="workspaces" class="overview-editor"[^>]*aria-labelledby="open-workspaces"[^>]*hidden/);
    const block = workspacePanel();
    for (const id of ['workspaces-rows', 'workspaces-add', 'workspaces-save', 'workspaces-refresh', 'workspaces-error']) {
      assert.ok(block.includes(`id="${id}"`), `缺少 id="${id}"`);
    }
    for (const label of ['路径', '知识源', '操作']) assert.ok(block.includes(`<th>${label}</th>`), `表头缺少 ${label}`);
    assert.match(block, /<button type="button" id="workspaces-add"/);
    assert.match(block, /<button type="button" id="workspaces-refresh"/);
    assert.match(block, /<button type="button" id="workspaces-save"/);
    assert.match(block, /项目 MCP/);
    assert.match(block, /不附加其他全局源/);
    assert.match(block, /根路径完全匹配/);
    assert.match(block, /workspaces\.json/);
    assert.match(block, /config\.json/);
  });

  it('HTML 无预渲染路径/组、无 fetch/XMLHttpRequest、无危险 DOM API', () => {
    const block = workspacePanel();
    assert.equal(/data-field=/.test(block), false, '不得在 HTML 预渲染字段路径');
    assert.equal(/value="[^"]*[\\/]/.test(block), false, '不得在 HTML 预渲染路径值');
    assert.equal(/<option/.test(block), false, '不得在 HTML 预渲染组选项');
    assert.equal(/fetch\(/.test(block), false);
    assert.equal(/XMLHttpRequest/.test(block), false);
    for (const needle of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function']) {
      assert.equal(readWeb('settings.html').includes(needle), false);
    }
    assert.equal(/eval\s*\(/.test(block), false);
  });

  it('console.js：SETTINGS_TABS 顺序、函数齐全、路由/字段/CSRF 头与 409 刷新分支', () => {
    const js = readWeb('console.js');
    assert.match(js, /var SETTINGS_TABS = \['llm', 'embedding', 'retrieval', 'logs', 'backups'\];/);
    for (const name of [
      'loadWorkspaces',
      'renderWorkspaces',
      'renderWorkspaceRows',
      'blankWorkspace',
      'workspacesSaveBody',
      'onWorkspacesAdd',
      'onWorkspacesSave',
      'onWorkspacesRefresh',
    ]) {
      assert.match(js, new RegExp(`function ${name}\\(`), `console.js 缺少 ${name}`);
    }
    assert.ok(js.includes("api('GET', '/api/settings/workspaces')"));
    assert.ok(js.includes("api('PUT', '/api/settings/workspaces'"));
    assert.match(js, /expectedDigest/);
    assert.match(js, /workspaces\[/);
    assert.match(js, /\.path'/);
    assert.match(js, /\.group'/);
    assert.match(js, /if \(state\.initialized && target === 'workspaces' && state\.workspaces === null\) void loadWorkspaces\(\);/);
    assert.match(js, /data-action/, '删除按钮应带 data-action');
    assert.match(js, /err\.status === 409/);
    assert.match(js, /await loadWorkspaces\(\)/);
    assert.match(js, /byId\('workspaces-add'\)/);
    assert.match(js, /byId\('workspaces-save'\)/);
    assert.match(js, /byId\('workspaces-refresh'\)/);
    assert.match(js, /onWorkspacesRefresh\(\)/);
  });

  it('console.js 安全约束：无危险 DOM/存储/控制台/执行 API，密钥字段仍只出现一次', () => {
    const js = readWeb('console.js');
    for (const needle of [
      'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'new Function',
      'localStorage', 'sessionStorage', 'Blob', 'createObjectURL',
    ]) {
      assert.equal(js.includes(needle), false, `console.js 不应包含 ${needle}`);
    }
    assert.equal(/eval\s*\(/.test(js), false);
    assert.equal(/console\.(log|warn|error|info)/.test(js), false);
    const hits = js.match(/apiKey(?!Env)/g) ?? [];
    assert.equal(hits.length, 1, '新增工作区区块不得引入 apiKey 字面量');
    for (const needle of ['account', 'user_id', 'api_key', 'sk-']) {
      assert.equal(js.includes(needle), false, `console.js 不应出现 ${needle}`);
    }
    assert.equal(/\buser\b/.test(js), false);
  });

  it('vm 真跑 workspacesSaveBody：trim 路径、保留 group、携带 expectedDigest', () => {
    const js = readWeb('console.js');
    const source = extractFunctionSource(js, 'workspacesSaveBody');
    const state = {
      workspaceRows: [
        { path: '  D:\\GitHub\\mlbb  ', group: 'mlbb' },
        { path: '/repo/app/', group: ' group-a ' },
      ],
      workspacesDigest: '0123456789abcdef',
    };
    const fn = vm.runInNewContext(
      `(function () {\n${source}\nreturn workspacesSaveBody;\n})()`,
      { state },
    ) as () => { workspaces: Array<{ path: string; group: string }>; expectedDigest: string };
    assert.deepEqual(JSON.parse(JSON.stringify(fn())), {
      workspaces: [
        { path: 'D:\\GitHub\\mlbb', group: 'mlbb' },
        { path: '/repo/app/', group: ' group-a ' },
      ],
      expectedDigest: '0123456789abcdef',
    });
  });

  it('blankWorkspace：默认组取当前 sources 首个 id（无源时为空串）', () => {
    const js = readWeb('console.js');
    const source = [
      extractFunctionSource(js, 'blankWorkspace'),
      extractFunctionSource(js, 'workspaceSourceIds'),
    ].join('\n');
    const run = (sources: unknown): { path: string; group: string } => {
      const fn = vm.runInNewContext(
        `(function () {\n${source}\nreturn blankWorkspace;\n})()`,
        { state: { sources } },
      ) as () => { path: string; group: string };
      return fn();
    };
    assert.deepEqual(JSON.parse(JSON.stringify(run({ sources: [{ id: 'mlbb' }, { id: 'global' }] }))), { path: '', group: 'mlbb' });
    assert.deepEqual(JSON.parse(JSON.stringify(run(null))), { path: '', group: '' });
  });

  it('搜索区块不存在时 resetSearch 是安全空操作', () => {
    const js = readWeb('search.js');
    const source = extractFunctionSource(js, 'resetSearch');
    let clearCalls = 0;
    let abortCalls = 0;
    const fn = vm.runInNewContext(
      `(function () {\n${source}\nreturn resetSearch;\n})()`,
      {
        byId: () => null,
        clear: () => { clearCalls += 1; },
        pending: { abort: () => { abortCalls += 1; } },
      },
    ) as () => void;
    assert.doesNotThrow(() => fn());
    assert.equal(abortCalls, 0);
    assert.equal(clearCalls, 0);
  });
});

// ---------------------------------------------------------------------------
// R4（CR-3）：工作区设置页行为级测试 —— vm 真跑 loadWorkspaces / onWorkspacesSave 等
// ---------------------------------------------------------------------------

interface FakeNode {
  tagName: string;
  attrs: Record<string, string>;
  children: unknown[];
  listeners: Record<string, Array<(...args: any[]) => void>>;
  [key: string]: unknown;
}

function fakeNode(tag: string): FakeNode {
  const node: FakeNode = {
    tagName: tag.toUpperCase(),
    attrs: {},
    children: [],
    listeners: {},
    className: '',
    textContent: '',
    value: '',
    disabled: false,
    hidden: false,
  };
  node.setAttribute = (name: string, value: unknown): void => {
    node.attrs[name] = String(value);
  };
  node.getAttribute = (name: string): string | null => (name in node.attrs ? node.attrs[name]! : null);
  node.append = (...children: unknown[]): void => {
    for (const child of children) node.children.push(child);
  };
  node.replaceChildren = (...children: unknown[]): void => {
    node.children.splice(0, node.children.length, ...children);
  };
  node.addEventListener = (type: string, listener: (...args: any[]) => void): void => {
    (node.listeners[type] ??= []).push(listener);
  };
  node.insertAdjacentElement = (_position: string, sibling: unknown): void => {
    node.children.push(sibling);
  };
  return node;
}

interface ConsoleBehaviorHarness {
  state: Record<string, any>;
  apiCalls: Array<{ method: string; path: string; body?: unknown }>;
  setBlockErrors: Array<{ id: string; message: string }>;
  notices: Array<{ kind: string; lines: unknown; label?: string }>;
  fieldErrorCalls: unknown[][];
  renderSourcesCalls: number;
  clearFieldErrorCalls: number;
  clearNoticesCalls: number;
  nodes: Map<string, FakeNode>;
}

type ApiHandler = (method: string, path: string, body: unknown) => unknown;

function runWorkspaceConsole(
  initialState: Record<string, any>,
  handler: ApiHandler,
): {
  harness: ConsoleBehaviorHarness;
  fns: {
    loadWorkspaces: () => Promise<void>;
    onWorkspacesSave: () => Promise<void>;
    onWorkspacesRefresh: () => Promise<void>;
    onWorkspacesAdd: () => void;
    renderWorkspaces: () => void;
    workspacesSaveBody: () => unknown;
  };
} {
  const js = readWeb('console.js');
  const names = [
    'describeError',
    'showRequestError',
    'isMasked',
    'renderSources',
    'workspaceError',
    'workspaceSourceIds',
    'workspaceRowsFromView',
    'blankWorkspace',
    'workspaceRow',
    'renderWorkspaceRows',
    'renderWorkspaces',
    'onWorkspacesAdd',
    'loadWorkspaces',
    'workspacesSaveBody',
    'onWorkspacesSave',
    'onWorkspacesRefresh',
  ];
  const source = names.map((name) => extractFunctionSource(js, name)).join('\n');
  const harness: ConsoleBehaviorHarness = {
    state: initialState,
    apiCalls: [],
    setBlockErrors: [],
    notices: [],
    fieldErrorCalls: [],
    renderSourcesCalls: 0,
    clearFieldErrorCalls: 0,
    clearNoticesCalls: 0,
    nodes: new Map(),
  };
  const byId = (id: string): FakeNode => {
    let node = harness.nodes.get(id);
    if (node === undefined) {
      node = fakeNode('div');
      harness.nodes.set(id, node);
    }
    return node;
  };
  const sandbox = {
    state: harness.state,
    api: async (method: string, path: string, body?: unknown) => {
      harness.apiCalls.push({ method, path, body });
      return await handler(method, path, body);
    },
    request: async (task: () => Promise<unknown>) => await task(),
    byId,
    el: (tag: string, className?: string, text?: unknown) => {
      const node = fakeNode(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    },
    clear: (node: FakeNode | undefined) => {
      (node as unknown as { replaceChildren?: () => void } | undefined)?.replaceChildren?.();
    },
    document: {
      createElement: (tag: string) => fakeNode(tag),
      querySelectorAll: () => [],
    },
    setBlockError: (id: string, message: string) => {
      harness.setBlockErrors.push({ id, message });
    },
    clearNotices: () => {
      harness.clearNoticesCalls += 1;
    },
    clearFieldErrors: () => {
      harness.clearFieldErrorCalls += 1;
    },
    fieldErrors: (fields: unknown) => {
      harness.fieldErrorCalls.push(Array.isArray(fields) ? fields : []);
    },
    notice: (kind: string, lines: unknown) => {
      harness.notices.push({ kind, lines });
    },
    noticeAction: (kind: string, lines: unknown, label: string) => {
      harness.notices.push({ kind, lines, label });
    },
    // renderSources 的无关依赖用最小桩，保留其末尾真实 renderWorkspaces() 调用。
    toggleSourcesMode: () => undefined,
    setValue: () => undefined,
    renderRows: () => undefined,
    renderIndexRows: () => undefined,
    renderWarnings: () => undefined,
    blankSource: () => ({ id: '', baseUrl: '', kbUri: '', project: 'p', scope: 'project', enabled: true }),
  };
  const fns = vm.runInNewContext(
    `(function () {\n${source}\nreturn { loadWorkspaces, onWorkspacesSave, onWorkspacesRefresh, onWorkspacesAdd, renderWorkspaces, workspacesSaveBody };\n})()`,
    sandbox,
  ) as {
    loadWorkspaces: () => Promise<void>;
    onWorkspacesSave: () => Promise<void>;
    onWorkspacesRefresh: () => Promise<void>;
    onWorkspacesAdd: () => void;
    renderWorkspaces: () => void;
    workspacesSaveBody: () => unknown;
  };
  return { harness, fns };
}

describe('R4 工作区设置页行为级测试（vm 真跑 console.js 函数）', () => {
  it('loadWorkspaces：写入 workspacesDigest/workspaceRows/configDigest 并触发渲染', async () => {
    const initial = {
      sources: null,
      configDigest: '',
      workspaces: null,
      workspacesDigest: '',
      workspaceRows: [],
    };
    const { harness, fns } = runWorkspaceConsole(initial, (method, path) => {
      if (method === 'GET' && path === '/api/settings/sources') {
        return { sources: [{ id: 'mlbb' }, { id: 'shared' }], digest: 'sources-digest-1' };
      }
      if (method === 'GET' && path === '/api/settings/workspaces') {
        return {
          version: 1,
          workspaces: [{ path: 'D:\\GitHub\\mlbb', group: 'mlbb' }],
          digest: '0123456789abcdef',
        };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    await fns.loadWorkspaces();
    assert.deepEqual(
      harness.apiCalls.map((call) => `${call.method} ${call.path}`),
      ['GET /api/settings/sources', 'GET /api/settings/workspaces'],
    );
    assert.equal(harness.state.workspacesDigest, '0123456789abcdef');
    assert.equal(harness.state.configDigest, 'sources-digest-1');
    assert.deepEqual(
      JSON.parse(JSON.stringify(harness.state.workspaceRows)),
      [{ path: 'D:\\GitHub\\mlbb', group: 'mlbb' }],
    );
    const tbody = harness.nodes.get('workspaces-rows');
    assert.equal(tbody?.children.length, 1, 'loadWorkspaces → renderSources → renderWorkspaces 必须渲染一行');
    assert.equal(harness.nodes.get('workspaces-save')?.disabled, false, '已加载后保存按钮可用');
    assert.equal(harness.setBlockErrors.some((entry) => entry.message !== ''), false, '不应显示区块错误');

    // onWorkspacesRefresh 复用 loadWorkspaces：已加载 sources 后只重拉 workspaces。
    await fns.onWorkspacesRefresh();
    assert.deepEqual(
      harness.apiCalls.map((call) => `${call.method} ${call.path}`),
      ['GET /api/settings/sources', 'GET /api/settings/workspaces', 'GET /api/settings/workspaces'],
    );
    assert.equal(harness.state.workspacesDigest, '0123456789abcdef');
  });

  it('onWorkspacesSave 成功：PUT body 带 trim 路径与 expectedDigest；写回 digest/rows 并提示成功', async () => {
    const initial = {
      sources: { sources: [{ id: 'mlbb' }], digest: 'sd' },
      workspaces: { version: 1, workspaces: [{ path: 'D:\\GitHub\\mlbb', group: 'mlbb' }], digest: 'olddigest' },
      workspacesDigest: 'olddigest',
      workspaceRows: [{ path: '  D:\\GitHub\\mlbb  ', group: 'mlbb' }],
    };
    const { harness, fns } = runWorkspaceConsole(initial, (method, path, body) => {
      if (method === 'PUT' && path === '/api/settings/workspaces') {
        assert.deepEqual(JSON.parse(JSON.stringify(body)), {
          workspaces: [{ path: 'D:\\GitHub\\mlbb', group: 'mlbb' }],
          expectedDigest: 'olddigest',
        });
        return {
          version: 1,
          workspaces: [{ path: 'D:\\GitHub\\mlbb', group: 'mlbb' }],
          digest: 'newdigest',
        };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    await fns.onWorkspacesSave();
    assert.equal(harness.apiCalls.length, 1);
    assert.equal(harness.apiCalls[0]?.method, 'PUT');
    assert.equal(harness.apiCalls[0]?.path, '/api/settings/workspaces');
    assert.equal(harness.state.workspacesDigest, 'newdigest');
    assert.deepEqual(
      JSON.parse(JSON.stringify(harness.state.workspaceRows)),
      [{ path: 'D:\\GitHub\\mlbb', group: 'mlbb' }],
    );
    assert.equal(
      harness.notices.some((entry) => entry.kind === 'ok' && JSON.stringify(entry.lines).includes('工作区映射已保存')),
      true,
      '成功提示必须出现',
    );
    assert.equal(harness.nodes.get('workspaces-rows')?.children.length, 1);
    assert.equal(harness.fieldErrorCalls.length, 0);
  });

  it('onWorkspacesSave 409：提示冲突并重新 GET 刷新 digest/rows', async () => {
    const initial = {
      sources: { sources: [{ id: 'shared' }], digest: 'sd' },
      workspaces: { version: 1, workspaces: [{ path: 'D:\\old', group: 'shared' }], digest: 'olddigest' },
      workspacesDigest: 'olddigest',
      workspaceRows: [{ path: 'D:\\old', group: 'shared' }],
    };
    let putCalls = 0;
    const { harness, fns } = runWorkspaceConsole(initial, (method, path) => {
      if (method === 'PUT' && path === '/api/settings/workspaces') {
        putCalls += 1;
        const conflict = new Error('工作区映射保存失败：digest 不一致');
        (conflict as unknown as { status: number }).status = 409;
        (conflict as unknown as { code: string }).code = 'ECONFLICT';
        (conflict as unknown as { fields: unknown[] }).fields = [];
        throw conflict;
      }
      if (method === 'GET' && path === '/api/settings/workspaces') {
        return {
          version: 1,
          workspaces: [{ path: 'D:\\new-repo', group: 'shared' }],
          digest: 'freshdigest',
        };
      }
      if (method === 'GET' && path === '/api/settings/sources') {
        return { sources: [{ id: 'shared' }], digest: 'sd' };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    await fns.onWorkspacesSave();
    assert.equal(putCalls, 1);
    assert.equal(
      harness.apiCalls.filter((call) => call.method === 'GET' && call.path === '/api/settings/workspaces').length,
      1,
      '409 后必须重新拉取工作区视图',
    );
    assert.equal(harness.state.workspacesDigest, 'freshdigest', '必须刷新为服务端最新 digest');
    assert.deepEqual(
      JSON.parse(JSON.stringify(harness.state.workspaceRows)),
      [{ path: 'D:\\new-repo', group: 'shared' }],
    );
    assert.equal(
      harness.setBlockErrors.some((entry) => entry.message.includes('已被其它页面或进程修改')),
      true,
      '必须出现冲突刷新提示',
    );
    assert.equal(
      harness.notices.some((entry) => entry.label === '刷新'),
      true,
      'showRequestError(409) 必须给出刷新入口',
    );
  });

  it('onWorkspacesSave 400：showRequestError 走 fieldErrors，字段路径原样传递', async () => {
    const initial = {
      sources: { sources: [{ id: 'mlbb' }], digest: 'sd' },
      workspaces: { version: 1, workspaces: [{ path: 'D:\\GitHub\\mlbb', group: 'mlbb' }], digest: 'olddigest' },
      workspacesDigest: 'olddigest',
      workspaceRows: [{ path: 'D:\\GitHub\\mlbb', group: 'mlbb' }],
    };
    const { harness, fns } = runWorkspaceConsole(initial, (method, path) => {
      if (method === 'PUT' && path === '/api/settings/workspaces') {
        const invalid = new Error('工作区映射保存失败：字段校验未通过');
        (invalid as unknown as { status: number }).status = 400;
        (invalid as unknown as { code: string }).code = 'EINVALID';
        (invalid as unknown as { fields: unknown[] }).fields = [
          { path: 'workspaces[0].path', message: 'path 需为绝对路径' },
          { path: 'workspaces[0].group', message: '组不存在：mlbb' },
        ];
        throw invalid;
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    await fns.onWorkspacesSave();
    assert.equal(harness.apiCalls.filter((call) => call.method === 'GET').length, 0, '400 不触发重拉');
    assert.equal(harness.fieldErrorCalls.length, 1, 'fieldErrors 必须被调用');
    assert.deepEqual(
      (harness.fieldErrorCalls[0] ?? []).map((field) => (field as { path: string }).path),
      ['workspaces[0].path', 'workspaces[0].group'],
    );
    assert.equal(
      harness.notices.some((entry) => entry.kind === 'error' && JSON.stringify(entry.lines).includes('workspaces[0].path')),
      true,
      '错误提示必须带字段路径',
    );
    assert.equal(harness.state.workspacesDigest, 'olddigest', '失败不得改动本地 digest/rows');
  });
});

describe('T2 工作区页面：真实页面可服务', () => {
  let server: ReturnType<typeof createHttpServer>;
  let baseUrl = '';

  before(async () => {
    server = createHttpServer({ gateway, config: defaultConfig(), log: null });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('GET /settings 与 /workspaces.js 200 且包含工作区区块与脚本', async () => {
    for (const pathname of ['/settings', '/settings.html']) {
      const res = await fetch(`${baseUrl}${pathname}`);
      const html = await res.text();
      assert.equal(res.status, 200, pathname);
      assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
      assert.match(html, /id="workspaces"/);
      assert.match(html, /id="open-workspaces"/);
      assert.match(html, /id="workspaces-rows"/);
      assert.match(html, /id="workspaces-save"/);
      assert.match(html, /synaptex_answer/);
      assert.doesNotMatch(html, /synaptex_search|synaptex_read/);
    }
    const script = await fetch(`${baseUrl}/workspaces.js`);
    assert.equal(script.status, 200);
    const js = await script.text();
    assert.match(js, /function loadWorkspaces\(/);
    assert.match(js, /function renderWorkspaces\(/);
    assert.match(js, /function workspacesSaveBody\(/);
  });
});

it('首次加载两个设置视图版本不一致时拒绝保存，单路失败时保留成功视图', () => {
  const state = { configDigest: 'previous', llm: {}, sources: {} };
  const messages: string[][] = [];
  const accept = vm.runInNewContext(
    '(' + extractFunctionSource(readWeb('config.js'), 'acceptConfigViews') + ')',
    { state, notice: (_kind: string, lines: string[]) => messages.push(lines), describeError: String },
  );
  const overview = { status: 'fulfilled', value: { config: { digest: 'first' } } };
  const llm = { status: 'fulfilled', value: { digest: 'first' } };
  accept(overview, llm, { status: 'fulfilled', value: { digest: 'later' } });
  assert.equal(state.configDigest, 'conflict');
  assert.match(messages[0]!.join(''), /加载期间配置已变更/);
  accept(overview, llm, { status: 'rejected', reason: 'offline' });
  assert.equal(state.sources, null);
  assert.equal(state.llm, llm.value);
  assert.equal(state.configDigest, 'first');
  assert.match(messages[1]!.join(''), /offline/);
});

it('状态面板根据运行时能力、密钥和索引区分不可用原因', () => {
  const label = vm.runInNewContext('(' + extractFunctionSource(readWeb('status.js'), 'answerStatusText') + ')');
  assert.match(label({ answerAvailable: false, keyConfigured: false }, { built: true }), /LLM key/);
  assert.match(label({ answerAvailable: false, keyConfigured: true }, { built: false }), /重建索引/);
  assert.match(label({ answerAvailable: false, keyConfigured: true }, { built: true }), /诊断/);
  assert.equal(label({ answerAvailable: true, keyConfigured: true }, { built: true }), '可用');
});

it('LLM and sources share a digest in both orders, connection tests preserve drafts', async () => {
  const js = readWeb('console.js');
  const names = ['onLlmSave','formValue','llmSaveBody','llmTestBody','onLlmTest','renderLlmTest',
    'clearKeyInput','onSourcesSave','sourcesSaveBody','syncConfigSave'];
  const source = names.map(name => extractFunctionSource(js, name)).join('\n');
  const nodes = new Map<string, FakeNode>();
  const byId = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, fakeNode('input'));
    return nodes.get(id)!;
  };
  const state = { configDigest: '0', workspacesDigest: 'separate' };
  const writes: string[] = [];
  let ok = true;
  const scope = {
    state, byId, KEY_FIELD: 'apiKey', request: (fn: () => Promise<void>) => fn(), confirmAction: () => true,
    clearFieldErrors() {}, notice() {}, renderStatus() {}, renderSources() {}, reloadLlmAndOverview() {},
    showRequestError(err: unknown) { throw err; },
    async api(method: string, route: string, body: {expectedDigest: string}) {
      if (method === 'POST') return { ok };
      if (method === 'GET') { assert.match(route, /overview/); return {}; }
      writes.push(body.expectedDigest);
      return { digest: String(writes.length) };
    },
  };
  const fns = vm.runInNewContext(source + '\n({onLlmSave,onLlmTest,onSourcesSave})', scope);
  for (ok of [true, false]) {
    for (const id of ['llm-base-url','llm-model','llm-answer-topk','llm-api-key']) byId(id).value = 'draft';
    await fns.onLlmTest();
    for (const id of ['llm-base-url','llm-model','llm-answer-topk']) assert.equal(byId(id).value, 'draft');
    assert.equal(byId('llm-api-key').value, '');
    assert.match(String(byId('llm-last-test').textContent), /重新填写/);
  }
  for (const save of [fns.onLlmSave,fns.onSourcesSave,fns.onSourcesSave,fns.onLlmSave]) await save();
  assert.deepEqual(writes, ['0','1','2','3']);
  assert.equal(state.workspacesDigest, 'separate');
});

it('同页交替保存 LLM 和知识源后，备份表立即显示全部新备份，读取失败不影响保存', async () => {
  const js = readWeb('console.js');
  const names = [
    'onLlmSave', 'onLlmClear', 'onSourcesSave', 'syncConfigSave', 'reloadBackups', 'renderBackupRows',
    'setBlockError', 'mergeBlockError', 'shouldShowEmpty', 'describeError',
  ];
  const source = names.map(name => extractFunctionSource(js, name)).join('\n');
  const nodes = new Map<string, FakeNode>();
  const byId = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, fakeNode('div'));
    return nodes.get(id)!;
  };
  const state = { configDigest: '0', llm: {}, backups: [] as { name: string }[] };
  const files: { name: string }[] = [];
  let reads = 0;
  let failRead = false;
  let createBackup = true;
  const scope = {
    state, byId, backupsError: '', confirmAction: () => true,
    request: (fn: () => Promise<void>) => fn(),
    clearFieldErrors() {}, clearKeyInput() {}, llmSaveBody() {}, sourcesSaveBody() {},
    reloadLlmAndOverview() {}, renderStatus() {}, renderSources() {}, notice() {},
    showRequestError(err: unknown) { throw err; },
    clear: (node: FakeNode) => { node.children.length = 0; },
    el: (tag: string) => fakeNode(tag),
    formatLocalTime: String, formatBytes: String,
    async api(method: string, route: string) {
      if (method === 'PUT') {
        if (!createBackup) return { digest: state.configDigest, noop: true };
        const name = 'config.json.bak-' + (files.length + 1);
        files.unshift({ name });
        return { digest: String(files.length), backupPath: name };
      }
      if (route === '/api/settings/overview') return {};
      assert.equal(route, '/api/settings/backups');
      reads++;
      if (failRead) throw new Error('offline');
      return files.slice();
    },
  };
  const fns = vm.runInNewContext(source + '\n({onLlmSave,onSourcesSave,onLlmClear})', scope);
  const rows = byId('logs-backup-rows');
  for (const save of [fns.onLlmSave, fns.onSourcesSave, fns.onSourcesSave, fns.onLlmSave]) {
    await save();
    assert.deepEqual(state.backups, files);
    assert.equal(rows.children.length, files.length);
    assert.equal(byId('logs-backups-empty').hidden, true);
  }
  createBackup = false;
  await fns.onLlmClear();
  assert.equal(reads, 4, '没有生成备份时不刷新');
  createBackup = true;
  failRead = true;
  await fns.onLlmClear();
  assert.equal(state.configDigest, '5');
  assert.equal(rows.children.length, 0);
  assert.equal(byId('logs-backups-empty').hidden, true);
  assert.match(String(byId('logs-backups-error').textContent), /offline/);
  failRead = false;
  await fns.onSourcesSave();
  assert.equal(rows.children.length, 6);
  assert.equal(byId('logs-backups-error').hidden, true);
});
