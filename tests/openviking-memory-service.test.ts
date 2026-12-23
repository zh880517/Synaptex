/**
 * OpenViking 记忆查询开关：真实 `startService` 端到端（P2 S4）。
 *
 * 断言口径（p2-plan §8.1-C）：真实监听端口上的 HTTP 请求 + 真实临时 `ovcli.conf` 落盘；
 * 证明「装配 → 路由 → 门面 → 文件」整条链路可用，而不是只测假门面。
 *
 * 安全边界：`confPath` / `dshHome` / `home` 全部来自 `makeTempDir()`（严格 `<repo>/.tmp/tests` 下），
 * 并显式传入 `openvikingMemory` 注入项；**绝不读写真实 `~/.openviking` / `~/.dsh`**。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { digestOf } from '../src/settings/config-store.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir, TEMP_ROOT } from './helpers/tmp.js';
import { registerProjectMcp } from './helpers/project-mcp.js';

const CANARY_ACC = 'CANARY_P2_ACC_3f9a';
const CANARY_KEY = 'sk-CANARY-P2-9d2f';

/** canonical 基准（2 空格 + 尾换行）；`plugin.dsh` 已含采集两键，但没有四个查询键。 */
const FIXTURE = `{
  "account": "${CANARY_ACC}",
  "url": "https://ov.example.test",
  "api_key": "${CANARY_KEY}",
  "plugin": {
    "enabled": true,
    "autoCapture": true,
    "dsh": {
      "enabled": true,
      "autoCapture": true
    }
  }
}
`;

const OFF_VALUES: Record<string, boolean> = {
  mcpEnabled: false,
  autoRecall: false,
  noAutoInject: true,
  sessionHistoryPointer: false,
};

interface JsonResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  body: any;
}

function writeHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'content-type': 'application/json', 'x-synaptex-request': '1', ...extra };
}

async function request(
  baseUrl: string,
  method: string,
  pathname: string,
  options: { headers?: Record<string, string>; body?: string } = {},
): Promise<JsonResponse> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  const text = await res.text();
  const isJson = (res.headers.get('content-type') ?? '').includes('application/json');
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    text,
    body: text === '' || !isJson ? undefined : JSON.parse(text),
  };
}

function getJson(baseUrl: string, pathname: string): Promise<JsonResponse> {
  return request(baseUrl, 'GET', pathname);
}

function postJson(
  baseUrl: string,
  pathname: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<JsonResponse> {
  return request(baseUrl, 'POST', pathname, {
    headers: writeHeaders(headers),
    body: JSON.stringify(payload),
  });
}

interface Ctx {
  dir: string;
  conf: string;
  dshHome: string;
  service: ServiceHandle;
  url: string;
  info: string[];
}

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) cleanupTempDir(dir);
});

interface StartOptions {
  /** 覆盖 conf 内容；`null` = 不创建（测 503 可选场景用）。 */
  fixture?: string | null;
  /** 复用同一个 dataDir（重启持久化用例用）。 */
  reuseDir?: string;
  withPlugin?: boolean;
}

async function startTestService(options: StartOptions = {}): Promise<Ctx> {
  const dir = options.reuseDir === undefined ? makeTempDir('ovm-svc-') : options.reuseDir;
  if (options.reuseDir === undefined) tempDirs.push(dir);
  const home = dir;
  const conf = path.join(home, '.openviking', 'ovcli.conf');
  const dshHome = path.join(home, '.dsh');
  mkdirSync(path.dirname(conf), { recursive: true });
  const fixture = options.fixture === undefined ? FIXTURE : options.fixture;
  // 复用同一 dataDir（重启用例）时**不要**重写 conf，否则会把上一轮的写入覆盖掉。
  const shouldWrite = options.reuseDir === undefined || options.fixture !== undefined;
  if (shouldWrite && fixture !== null) writeFileSync(conf, fixture);
  if (options.withPlugin === true) {
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      path.join(profileDir, 'package.json'),
      JSON.stringify({ dsh: { profile: { bundles: ['@openviking/dsh-memory-plugin'] } } }),
    );
    const pkgDir = path.join(dshHome, 'node_modules', '@openviking', 'dsh-memory-plugin');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '7.7.7' }));
  }
  const info: string[] = [];
  const service = await startService({
    config: defaultConfig(),
    dataDir: dir,
    port: 0,
    lockFile: null,
    secretStore: createMemorySecretStore('sk-e2e-initial'),
    createGateway: (): GatewayRunner => ({
      async search(query: string): Promise<SearchResponse> {
        return { query, results: [], latencyMs: 1, degraded: false };
      },
    }),
    createAnswer: () => undefined,
    createMemoryTools: () => [],
    log: null,
    info: (line: string) => {
      info.push(line);
    },
    error: () => undefined,
    openvikingMemory: { confPath: conf, dshHome, home },
  });
  return { dir, conf, dshHome, service, url: `http://127.0.0.1:${service.port}`, info };
}

async function stop(ctx: Ctx): Promise<void> {
  await ctx.service.close();
}

function backupsOf(conf: string): string[] {
  try {
    return readdirSync(path.dirname(conf)).filter((name) => name.includes('.bak-')).sort();
  } catch {
    return [];
  }
}

/** 该路径严格位于 `TEMP_ROOT` 之下（证明确实没读真实 home）。 */
function isUnderTempRoot(target: string): boolean {
  const relative = path.relative(TEMP_ROOT, path.resolve(target));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

describe('P2 记忆查询：真实 startService 端到端', () => {
  it('E1 GET 200：路径来自注入且严格在 TEMP_ROOT 下（未读真实 home）', async () => {
    const ctx = await startTestService();
    try {
      const res = await getJson(ctx.url, '/api/settings/openviking-memory');
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.path, path.resolve(ctx.conf));
      assert.equal(res.body.pathSource, 'injected');
      assert.equal(isUnderTempRoot(res.body.path), true, `注入路径必须在 .tmp/tests 下：${res.body.path}`);
      assert.equal(res.body.available, true);
      assert.equal(res.body.queryAccess, 'on');
      assert.equal(res.text.includes(CANARY_ACC), false, '视图不得包含 account');
      assert.equal(res.text.includes(CANARY_KEY), false, '视图不得包含 api_key');
    } finally {
      await stop(ctx);
    }
  });

  it('E2 POST off 真实落盘：四键取反，enabled/autoCapture 不变', async () => {
    const ctx = await startTestService();
    try {
      const res = await postJson(ctx.url, '/api/settings/openviking-memory', { queryAccess: 'off' });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.queryAccess, 'off');
      assert.deepEqual(res.body.changed, [
        'plugin.dsh.mcpEnabled',
        'plugin.dsh.autoRecall',
        'plugin.dsh.noAutoInject',
        'plugin.dsh.sessionHistoryPointer',
      ]);
      const saved = JSON.parse(readFileSync(ctx.conf, 'utf8')) as {
        plugin: { enabled: unknown; autoCapture: unknown; dsh: Record<string, unknown> };
      };
      for (const [key, value] of Object.entries(OFF_VALUES)) assert.equal(saved.plugin.dsh[key], value, key);
      assert.equal(saved.plugin.enabled, true, '采集开关不得被写');
      assert.equal(saved.plugin.autoCapture, true, '采集开关不得被写');
      assert.equal(saved.plugin.dsh.enabled, true);
      assert.equal(saved.plugin.dsh.autoCapture, true);
    } finally {
      await stop(ctx);
    }
  });

  it('E3 备份真实存在且内容 = 写前字节，backupPath 指向它', async () => {
    const ctx = await startTestService();
    try {
      const res = await postJson(ctx.url, '/api/settings/openviking-memory', { queryAccess: 'off' });
      assert.equal(res.status, 200, res.text);
      const backupPath = String(res.body.backupPath);
      assert.equal(existsSync(backupPath), true);
      assert.equal(readFileSync(backupPath, 'utf8'), FIXTURE, '备份必须是写前原文');
      assert.deepEqual(backupsOf(ctx.conf), [path.basename(backupPath)]);
    } finally {
      await stop(ctx);
    }
  });

  it('E4 再次 GET：queryAccess=off 且 digest 等于新文件摘要', async () => {
    const ctx = await startTestService();
    try {
      await postJson(ctx.url, '/api/settings/openviking-memory', { queryAccess: 'off' });
      const view = await getJson(ctx.url, '/api/settings/openviking-memory');
      assert.equal(view.body.queryAccess, 'off');
      assert.equal(view.body.digest, digestOf(readFileSync(ctx.conf, 'utf8')));
      assert.equal(view.body.knobs.mcpEnabled.value, false);
      assert.equal(view.body.knobs.mcpEnabled.source, 'plugin.dsh');
    } finally {
      await stop(ctx);
    }
  });

  it('E5 POST on 带 expectedDigest → 回到 on；备份数 +1（同秒 -2 后缀）', async () => {
    const ctx = await startTestService();
    try {
      await postJson(ctx.url, '/api/settings/openviking-memory', { queryAccess: 'off' });
      const view = await getJson(ctx.url, '/api/settings/openviking-memory');
      const res = await postJson(ctx.url, '/api/settings/openviking-memory', {
        queryAccess: 'on',
        expectedDigest: view.body.digest,
      });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.queryAccess, 'on');
      assert.equal(backupsOf(ctx.conf).length, 2, '两次写入各留一份备份');
      const saved = JSON.parse(readFileSync(ctx.conf, 'utf8')) as { plugin: { dsh: Record<string, unknown> } };
      assert.equal(saved.plugin.dsh.mcpEnabled, true);
      assert.equal(saved.plugin.dsh.noAutoInject, false);
    } finally {
      await stop(ctx);
    }
  });

  it('E6 过期 digest → 409 ECONFLICT 且文件字节不变', async () => {
    const ctx = await startTestService();
    try {
      const before = readFileSync(ctx.conf);
      const res = await postJson(ctx.url, '/api/settings/openviking-memory', {
        queryAccess: 'off',
        expectedDigest: '0'.repeat(16),
      });
      assert.equal(res.status, 409, res.text);
      assert.equal(res.body.error.code, 'ECONFLICT');
      assert.deepEqual(readFileSync(ctx.conf), before);
    } finally {
      await stop(ctx);
    }
  });

  it('E7 restore：文件逐字节回到最初，restoredFrom 正确', async () => {
    const ctx = await startTestService();
    try {
      const applied = await postJson(ctx.url, '/api/settings/openviking-memory', { queryAccess: 'off' });
      const name = path.basename(String(applied.body.backupPath));
      const view = await getJson(ctx.url, '/api/settings/openviking-memory');
      const res = await postJson(ctx.url, '/api/settings/openviking-memory/restore', {
        name,
        expectedDigest: view.body.digest,
      });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.restoredFrom, name);
      assert.equal(readFileSync(ctx.conf, 'utf8'), FIXTURE, '恢复必须逐字节还原');
    } finally {
      await stop(ctx);
    }
  });

  it('E8 重启 startService（同一 dataDir/confPath）→ off 仍在（持久化真实）', async () => {
    const first = await startTestService();
    let dir = first.dir;
    try {
      const res = await postJson(first.url, '/api/settings/openviking-memory', { queryAccess: 'off' });
      assert.equal(res.status, 200, res.text);
    } finally {
      await stop(first);
    }
    const second = await startTestService({ reuseDir: dir });
    try {
      const view = await getJson(second.url, '/api/settings/openviking-memory');
      assert.equal(view.body.queryAccess, 'off');
      assert.equal(view.body.path, path.resolve(second.conf));
    } finally {
      await stop(second);
    }
  });

  it('E9 dshHome 注入：插件已安装 + 版本从假 node_modules 读出', async () => {
    const ctx = await startTestService({ withPlugin: true });
    try {
      const view = await getJson(ctx.url, '/api/settings/openviking-memory');
      assert.equal(view.body.plugin.installed, true);
      assert.deepEqual(view.body.plugin.profiles, ['desktop']);
      assert.equal(view.body.plugin.version, '7.7.7');
      assert.equal(view.body.plugin.note, undefined);
    } finally {
      await stop(ctx);
    }
  });

  it('E10 零回归 + 关闭释放：/settings、/api/settings/llm、/mcp/<id> 均正常；close 后端口可重绑', async () => {
    const ctx = await startTestService();
    const port = ctx.service.port;
    try {
      const page = await request(ctx.url, 'GET', '/settings');
      assert.equal(page.status, 200, page.text);
      assert.match(page.text, /data-page="settings"/);

      const llm = await getJson(ctx.url, '/api/settings/llm');
      assert.equal(llm.status, 200, llm.text);

      const overview = await getJson(ctx.url, '/api/settings/overview');
      assert.equal(overview.status, 200, overview.text);
      assert.deepEqual(Object.keys(overview.body), [
        'version', 'uptimeMs', 'server', 'dataDir', 'paths', 'config', 'llm', 'openviking', 'index', 'stats', 'sessions', 'tray',
      ], 'overview 键集不得因 P2 变化');

      const endpoint = await registerProjectMcp(ctx.url, ctx.dir);
      const mcp = await request(ctx.url, 'POST', endpoint.pathname, {
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'p2-e2e', version: '0.0.0' } },
        }),
      });
      assert.equal(mcp.status, 200, mcp.text);
      assert.equal(mcp.body.result?.serverInfo?.name, 'synaptex');

      // 关闭只发生在 finally；这里先断言服务确实在监听。
      assert.equal(ctx.service.server.listening, true);
    } finally {
      await stop(ctx);
    }
    assert.equal(ctx.service.server.listening, false);
    await new Promise<void>((resolve, reject) => {
      const server = createNetServer();
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => server.close(() => resolve()));
    });
  });

  it('E11 门面已装配：ServiceHandle.openvikingMemory 可直接 view（不经 HTTP）', async () => {
    const ctx = await startTestService();
    try {
      const view = ctx.service.openvikingMemory.view();
      assert.equal(view.path, path.resolve(ctx.conf));
      assert.equal(view.queryAccess, 'on');
      assert.equal(view.available, true);
    } finally {
      await stop(ctx);
    }
  });
});
