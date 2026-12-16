/**
 * MCP 接入检测（模块 + HTTP 契约）。
 *
 * 检测只读：测试在 `.tmp/tests` 里造 `~/.dsh`、`~/.claude.json`、`~/.codex`，
 * 断言不会碰真实用户目录；接入片段只做字符串，不写外部工具配置。
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { buildMcpIntegrationView } from '../src/integration/agents.js';
import { createHttpServer } from '../src/server/index.js';
import type { HttpConsoleDeps } from '../src/server/index.js';
import type { GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const URL = 'http://127.0.0.1:4318/mcp';

const gateway: GatewayRunner = {
  async search(query: string): Promise<SearchResponse> {
    return { query, results: [], latencyMs: 1, degraded: false };
  },
};

function makeHome(): string {
  const dir = makeTempDir('agent-integration-');
  mkdirSync(path.join(dir, '.dsh', 'profiles', 'desktop'), { recursive: true });
  writeFileSync(path.join(dir, '.claude.json'), '{}\n', 'utf8');
  mkdirSync(path.join(dir, '.codex'), { recursive: true });
  writeFileSync(path.join(dir, '.codex', 'config.toml'), '[features]\n', 'utf8');
  return dir;
}

const created: string[] = [];

after(() => {
  for (const dir of created) cleanupTempDir(dir);
});

describe('MCP 接入检测（模块）', () => {
  it('检测 DSH / Claude Code / Codex 目录并生成各自格式的配置片段', () => {
    const home = makeHome();
    created.push(home);
    const view = buildMcpIntegrationView({ mcpUrl: URL, home });

    assert.equal(view.server.name, 'synaptex');
    assert.equal(view.server.transport, 'streamable-http');
    assert.equal(view.server.url, URL);
    assert.deepEqual(view.server.tools, ['synaptex_answer']);
    assert.match(view.manual.prompt, /synaptex_answer/);
    assert.match(view.manual.prompt, /workspace/);
    assert.equal(view.manual.prompt.includes('synaptex_search'), false);
    assert.equal(view.manual.prompt.includes('synaptex_expand'), false);
    assert.match(view.manual.prompt, /streamable-http/);
    assert.ok(view.manual.prompt.includes(URL));

    const dsh = view.agents.find((agent) => agent.id === 'dsh');
    const claude = view.agents.find((agent) => agent.id === 'claude');
    const codex = view.agents.find((agent) => agent.id === 'codex');
    assert.ok(dsh && claude && codex);
    assert.equal(dsh.detected, true);
    assert.equal(claude.detected, true);
    assert.equal(codex.detected, true);
    assert.equal(dsh.path, '~/.dsh');
    assert.equal(dsh.configPath, '~/.dsh/profiles/desktop/cordis.patch.yml');
    assert.deepEqual(dsh.profiles, ['desktop']);
    assert.match(dsh.snippet, /@deepseek-ai\/dsh-mcp-client/);
    assert.ok(dsh.snippet.includes(URL));

    assert.equal(claude.configPath, '~/.claude.json');
    const claudeConfig = JSON.parse(claude.snippet) as {
      mcpServers: { synaptex: { type: string; url: string } };
    };
    assert.equal(claudeConfig.mcpServers.synaptex.type, 'http');
    assert.equal(claudeConfig.mcpServers.synaptex.url, URL);

    assert.equal(codex.configPath, '~/.codex/config.toml');
    assert.ok(codex.snippet.includes('[mcp_servers.synaptex]'));
    assert.ok(codex.snippet.includes(`url = "${URL}"`));
  });

  it('目录不存在时 detected=false，仍给出预期目标但 UI 可隐藏按钮', () => {
    const home = makeTempDir('agent-integration-empty-');
    created.push(home);
    const view = buildMcpIntegrationView({ mcpUrl: URL, home });
    for (const agent of view.agents) {
      assert.equal(agent.detected, false, `${agent.id} 不应被检测到`);
      assert.ok(agent.configPath.startsWith('~/'), `${agent.id} 应有展示用目标路径`);
    }
    assert.equal(view.agents.find((agent) => agent.id === 'dsh')?.configPath, '~/.dsh/profiles/<profile>/cordis.patch.yml');
  });

  it('DSH 多个 profile 时使用 <profile> 占位并列出 profile', () => {
    const home = makeTempDir('agent-integration-multi-');
    created.push(home);
    mkdirSync(path.join(home, '.dsh', 'profiles', 'web'), { recursive: true });
    mkdirSync(path.join(home, '.dsh', 'profiles', 'desktop'), { recursive: true });
    const view = buildMcpIntegrationView({ mcpUrl: URL, home });
    const dsh = view.agents.find((agent) => agent.id === 'dsh');
    assert.ok(dsh);
    assert.deepEqual(dsh.profiles, ['desktop', 'web']);
    assert.equal(dsh.configPath, '~/.dsh/profiles/<profile>/cordis.patch.yml');
    assert.match(dsh.instructions, /desktop \/ web/);
  });

  it('CODEX_HOME 可覆盖检测目录', () => {
    const home = makeTempDir('agent-integration-env-');
    created.push(home);
    const codexHome = path.join(home, 'custom-codex');
    mkdirSync(codexHome, { recursive: true });
    const view = buildMcpIntegrationView({
      mcpUrl: URL,
      home,
      env: { CODEX_HOME: codexHome },
    });
    const codex = view.agents.find((agent) => agent.id === 'codex');
    assert.ok(codex);
    assert.equal(codex.detected, true);
    assert.equal(codex.path, '~/custom-codex');
    assert.equal(codex.configPath, '~/custom-codex/config.toml');
  });
});

describe('GET /api/integration/agents', () => {
  const servers: ReturnType<typeof createHttpServer>[] = [];

  async function start(consoleDeps: HttpConsoleDeps | undefined): Promise<number> {
    const server = createHttpServer({
      gateway,
      config: defaultConfig(),
      log: null,
      ...(consoleDeps === undefined ? {} : { console: consoleDeps }),
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    servers.push(server);
    return (server.address() as AddressInfo).port;
  }

  after(async () => {
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  function fakeDeps(): HttpConsoleDeps {
    return {
      settings: { snapshot: () => ({ digest: 'd', invalid: [], exists: true }) },
      llm: {} as HttpConsoleDeps['llm'],
      sources: {} as HttpConsoleDeps['sources'],
      dataDir: 'C:\\integration',
      startedAt: Date.now(),
      agentIntegration: {
        view: (input) => {
          const view = buildMcpIntegrationView({ mcpUrl: input.mcpUrl, home: 'C:\\empty-home' });
          return view;
        },
      },
    };
  }

  it('200：使用实际监听端点生成 mcpUrl，返回手动提示词与 agent 列表', async () => {
    const port = await start(fakeDeps());
    const response = await fetch(`http://127.0.0.1:${port}/api/integration/agents`);
    assert.equal(response.status, 200);
    const body = await response.json() as {
      server: { url: string };
      manual: { prompt: string };
      agents: { id: string }[];
    };
    assert.equal(body.server.url, `http://127.0.0.1:${port}/mcp`);
    assert.match(body.manual.prompt, new RegExp(`127\\.0\\.0\\.1:${port}/mcp`));
    assert.deepEqual(body.agents.map((agent) => agent.id), ['dsh', 'claude', 'codex']);
  });

  it('HEAD 200；POST 405 + allow GET', async () => {
    const port = await start(fakeDeps());
    const head = await fetch(`http://127.0.0.1:${port}/api/integration/agents`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    const post = await fetch(`http://127.0.0.1:${port}/api/integration/agents`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET');
  });

  it('未装配 console/agentIntegration → 503 EUNAVAILABLE', async () => {
    const port = await start(undefined);
    const response = await fetch(`http://127.0.0.1:${port}/api/integration/agents`);
    assert.equal(response.status, 503);
    const body = await response.json() as { error?: { code?: string } };
    assert.equal(body.error?.code, 'EUNAVAILABLE');
  });
});
