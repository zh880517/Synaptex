/**
 * T7 · MCP 工具面切换 + workspace 分支 + 回退 KB JSON + 接入/工具表同步（plan.md §3.7 / 测试清单 T7）。
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { defaultConfig } from '../src/config.js';
import { buildMcpIntegrationView } from '../src/integration/agents.js';
import { createMcpServer, type McpServerOptions } from '../src/mcp.js';
import { createHttpServer } from '../src/server/index.js';
import type {
  AnswerResult,
  AnswerRunner,
  GatewayRunner,
  KbSection,
  SearchContext,
  SearchHit,
  SearchResponse,
  SectionStore,
  WorkspaceAnswerInput,
  WorkspaceAnswerResult,
  WorkspaceAnswerRunner,
} from '../src/types.js';
import { WorkspaceInputError } from '../src/workspace/store.js';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from './helpers/tmp.js';

const SECTION: KbSection = { uri: 'viking://kb/A.md', heading: 'H', level: 2, text: '正文' };

const HIT: SearchHit = {
  uri: SECTION.uri,
  heading: SECTION.heading,
  rank: 1,
  score: 0.9,
  lexical: 0.5,
  snippet: '片段',
};

const HIT_ANNOTATED: SearchHit = {
  ...HIT,
  source: 'mlbb',
  project: 'mltrunk',
  scope: 'project',
};

function emptyDigest() {
  return { points: [], citations: [], chars: 0, tokensEstimate: 0 };
}

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  return content?.[0]?.text ?? '';
}

interface HarnessOptions {
  gateway?: GatewayRunner;
  /** 显式传 null 表示不装配 answer backend。 */
  answer?: AnswerRunner | null;
  workspaceAnswer?: WorkspaceAnswerRunner;
  /** 是否装配默认 workspaceAnswer（缺省不装配）。 */
}

interface Harness {
  client: Client;
  searchCalls: Array<{ query: string; topK?: number; context?: SearchContext }>;
  answerCalls: Array<{ query: string; topK?: number; mode?: string; context?: SearchContext }>;
  workspaceCalls: WorkspaceAnswerInput[];
}

function makeGateway(searchCalls: Harness['searchCalls'], options: {
  impl?: (query: string, topK?: number, context?: SearchContext) => Promise<SearchResponse>;
} = {}): GatewayRunner {
  return {
    async search(query, topK, context) {
      searchCalls.push({ query, topK, context });
      if (options.impl) return await options.impl(query, topK, context);
      return { query, results: [HIT], latencyMs: 1, degraded: false };
    },
  };
}

function makeAnswerFor(record: Harness['answerCalls'], handler?: (query: string, topK?: number, mode?: any, context?: SearchContext) => Promise<AnswerResult>): AnswerRunner {
  return {
    async answer(query, topK, mode, context) {
      record.push({ query, topK, mode, context });
      if (handler) return await handler(query, topK, mode, context);
      return {
        query,
        answer: emptyDigest(),
        results: [],
        latencyMs: 1,
        degraded: false,
        mode: mode ?? 'fast',
      };
    },
  };
}

function serverOptionsFor(options: HarnessOptions, harness: Omit<Harness, 'client'>): McpServerOptions {
  const gateway = options.gateway ?? makeGateway(harness.searchCalls);
  const answer = options.answer === null ? undefined : (options.answer ?? makeAnswerFor(harness.answerCalls));
  const opts: McpServerOptions = {
    gateway,
    sections: { getSections: () => [SECTION] } as SectionStore,
    ...(answer === undefined ? {} : { answer }),
  };
  if (options.workspaceAnswer !== undefined) {
    const inner = options.workspaceAnswer;
    opts.workspaceAnswer = {
      async answerWorkspace(input) {
        harness.workspaceCalls.push(input);
        return inner.answerWorkspace(input);
      },
    };
  }
  return opts;
}

async function withMcp(options: HarnessOptions, run: (harness: Harness) => Promise<void>): Promise<void> {
  const harness: Harness = {
    client: undefined as unknown as Client,
    searchCalls: [],
    answerCalls: [],
    workspaceCalls: [],
  };
  const server = createMcpServer(serverOptionsFor(options, harness));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'synaptex-mcp-ws-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  harness.client = client;
  try {
    await run(harness);
  } finally {
    await client.close();
    await server.close();
  }
}

function okWorkspace(text: string): WorkspaceAnswerRunner {
  return {
    async answerWorkspace(input): Promise<WorkspaceAnswerResult> {
      return {
        query: input.query,
        text,
        answered: true,
        results: [],
        degraded: false,
        latencyMs: 1,
      };
    },
  };
}

describe('T7 MCP 工具面与不带 workspace 回退', () => {
  it('tools/list 只有 synaptex_answer（含可选 workspace），无 search/expand', async () => {
    await withMcp({}, async ({ client }) => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), ['synaptex_answer']);
      assert.match(tools[0]!.description!, /优先复用.*无需调用/);
      const props = tools[0]!.inputSchema.properties as Record<string, any>;
      assert.equal(props.workspace?.type, 'string');
      assert.deepEqual(tools[0]!.inputSchema.required, ['query'], 'workspace 非必填');
      assert.equal(tools.some((tool) => tool.name === 'synaptex_search'), false);
      assert.equal(tools.some((tool) => tool.name === 'synaptex_expand'), false);
    });
  });

  it('不带 workspace 成功：points 用 \\n 连接为纯文本；透传 mode/project/scopes（context.federation=false）', async () => {
    const seenCalls: Harness['answerCalls'] = [];
    const answer = makeAnswerFor(seenCalls, async (query, _topK, mode) => ({
      query,
      answer: {
        points: [{ text: '要点一', citations: ['x'] }, { text: '要点二', citations: [] }],
        citations: ['x'],
        chars: 6,
        tokensEstimate: 3,
      },
      results: [],
      latencyMs: 1,
      degraded: false,
      mode: mode ?? 'fast',
    }));
    await withMcp({ answer }, async ({ client }) => {
      const result = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: 'q', topK: 3, mode: 'deep', project: ' p1 ', scopes: ['project', 'project'] },
      });
      assert.equal(result.isError, undefined);
      assert.equal(firstText(result), '要点一\n要点二');
      assert.equal(seenCalls.length, 1);
      assert.deepEqual(seenCalls[0], {
        query: 'q',
        topK: 3,
        mode: 'deep',
        context: { federation: false, project: 'p1', scopes: ['project'] },
      });
    });
  });

  it('空 points / abstain / degraded 抽取式兜底 → 回退 KB JSON（无 toolRefs/federation）', async () => {
    const variants: Array<{ result: AnswerResult; expectDegraded: boolean }> = [
      {
        result: {
          query: 'q',
          answer: emptyDigest(),
          results: [HIT_ANNOTATED],
          latencyMs: 1,
          degraded: false,
          partial: true,
          error: 'partial failure',
          sources: ['mlbb', 'global'],
        },
        expectDegraded: false,
      },
      {
        result: {
          query: 'q',
          answer: emptyDigest(),
          results: [HIT],
          latencyMs: 1,
          degraded: false,
          abstain: 'low-score',
        },
        expectDegraded: false,
      },
      {
        result: {
          query: 'q',
          answer: { points: [{ text: '抽取式要点', citations: [] }], citations: [], chars: 5, tokensEstimate: 3 },
          results: [HIT],
          latencyMs: 1,
          degraded: true,
        },
        expectDegraded: true,
      },
    ];
    for (const variant of variants) {
      const answer: AnswerRunner = { async answer() { return variant.result; } };
      await withMcp({ answer }, async ({ client }) => {
        const result = await client.callTool({ name: 'synaptex_answer', arguments: { query: 'q' } });
        assert.notEqual(result.isError, true);
        const body = JSON.parse(firstText(result)) as Record<string, any>;
        assert.equal(body.query, 'q');
        assert.equal(body.degraded, variant.expectDegraded);
        assert.equal(Array.isArray(body.results), true);
        assert.equal(body.results.length, 1);
        assert.equal('lexical' in body.results[0], false, '回退结果沿用旧 search 投影（不含 lexical）');
        if (variant.result.partial) assert.equal(body.partial, true);
        if (variant.result.sources) assert.deepEqual(body.sources, variant.result.sources);
        if (variant.result.error) assert.equal(body.error, variant.result.error);
        if (variant.result.abstain) assert.equal(body.error, undefined);
        assert.equal('toolRefs' in body, false);
        assert.equal('federation' in body, false);
        assert.equal('answer' in body, false);
      });
    }
  });

  it('无 answer backend → 回退 KB JSON（不是 isError），gateway context 强制 federation:false', async () => {
    await withMcp({ answer: null }, async ({ client, searchCalls }) => {
      const result = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: 'q', topK: 2, project: ' p1 ' },
      });
      assert.notEqual(result.isError, true);
      assert.deepEqual(searchCalls, [{ query: 'q', topK: 2, context: { federation: false, project: 'p1' } }]);
      assert.deepEqual(JSON.parse(firstText(result)), {
        query: 'q',
        degraded: false,
        results: [{
          uri: HIT.uri, heading: HIT.heading, rank: HIT.rank, score: HIT.score, snippet: HIT.snippet,
        }],
      });
    });

    // gateway 抛错：degraded:true + error 截断到 300，不回显超长细节。
    const throwingGateway: GatewayRunner = {
      async search() {
        throw new Error('e'.repeat(500));
      },
    };
    await withMcp({ answer: null, gateway: throwingGateway }, async ({ client }) => {
      const result = await client.callTool({ name: 'synaptex_answer', arguments: { query: 'q' } });
      assert.notEqual(result.isError, true);
      const body = JSON.parse(firstText(result)) as { query: string; degraded: boolean; results: unknown[]; error: string };
      assert.equal(body.query, 'q');
      assert.equal(body.degraded, true);
      assert.deepEqual(body.results, []);
      assert.equal(body.error.length, 300);
    });
  });

  it('CR-1：回退 JSON 剔除 DSH 失败段（fast/deep failed），保留 KB 侧 error', async () => {
    const dshOnly: AnswerResult = {
      query: 'q',
      answer: emptyDigest(),
      results: [HIT],
      latencyMs: 1,
      degraded: true,
      error: 'fast failed: DSH agent answer timeout; deep failed: DSH agents 服务不可用',
    };
    await withMcp({ answer: { async answer() { return dshOnly; } } }, async ({ client }) => {
      const result = await client.callTool({ name: 'synaptex_answer', arguments: { query: 'q' } });
      assert.notEqual(result.isError, true);
      const body = JSON.parse(firstText(result)) as Record<string, any>;
      assert.equal(body.query, 'q');
      assert.equal(body.degraded, true);
      assert.equal(body.results.length, 1);
      assert.equal(body.error, undefined, 'DSH 失败文案不得出现在回退 JSON');
      assert.equal(/DSH|fast failed|deep failed/i.test(firstText(result)), false);
      assert.equal('toolRefs' in body, false);
      assert.equal('federation' in body, false);
    });

    const mixed: AnswerResult = {
      query: 'q',
      answer: emptyDigest(),
      results: [HIT],
      latencyMs: 1,
      degraded: true,
      error: 'kb source b down; fast failed: DSH runtime boot timeout; deep answer had no supported citations',
    };
    await withMcp({ answer: { async answer() { return mixed; } } }, async ({ client }) => {
      const result = await client.callTool({ name: 'synaptex_answer', arguments: { query: 'q' } });
      const body = JSON.parse(firstText(result)) as Record<string, any>;
      assert.equal(body.error, 'kb source b down', 'KB 侧 error 段照常透传');
      assert.equal(/DSH|fast failed|deep answer/i.test(firstText(result)), false);
    });
  });
});

describe('T7 MCP workspace 分支', () => {
  it('workspace 非法路径 → isError（workspace 参数无效：…），不调用 workspaceAnswer', async () => {
    const dir = makeTempDir('mcp-ws-invalid-');
    try {
      const file = path.join(dir, 'a.txt');
      writeFileSync(file, 'x', 'utf8');
      const cases = ['', 'relative/path', path.join(dir, 'missing'), file];
      await withMcp({ workspaceAnswer: okWorkspace('text') }, async ({ client, workspaceCalls }) => {
        for (const workspace of cases) {
          const result = await client.callTool({
            name: 'synaptex_answer',
            arguments: { query: 'q', workspace },
          });
          assert.equal(result.isError, true, JSON.stringify(workspace));
          assert.match(firstText(result), /^workspace 参数无效：/);
        }
        assert.equal(workspaceCalls.length, 0);
      });
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('workspace 成功 → 单 text block 纯文本；透传规范化 workspace 与 query/topK', async () => {
    const dir = makeTempDir('mcp-ws-ok-');
    try {
      const normalized = path.resolve(dir);
      await withMcp({
        workspaceAnswer: {
          async answerWorkspace(input) {
            return {
              query: input.query,
              text: '# 答案\n参考（src/a.ts:1-2）',
              answered: true,
              results: [],
              degraded: false,
              latencyMs: 2,
            };
          },
        },
      }, async ({ client, workspaceCalls }) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '问题', workspace: `${dir}${path.sep}`, topK: 7 },
        });
        assert.notEqual(result.isError, true);
        assert.equal(firstText(result), '# 答案\n参考（src/a.ts:1-2）');
        assert.deepEqual(workspaceCalls, [{ query: '问题', workspace: normalized, topK: 7 }]);
      });
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('workspace answered=false → 回退 KB JSON（组范围结果/归属/error/partial/sources，无代码结果与 DSH 字段）', async () => {
    const dir = makeTempDir('mcp-ws-fallback-');
    try {
      const runner: WorkspaceAnswerRunner = {
        async answerWorkspace() {
          return {
            query: 'q',
            text: '',
            answered: false,
            results: [HIT_ANNOTATED],
            degraded: false,
            partial: true,
            error: 'partial failure',
            sources: ['mlbb', 'global'],
            latencyMs: 2,
          };
        },
      };
      await withMcp({ workspaceAnswer: runner }, async ({ client }) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: 'q', workspace: dir },
        });
        assert.notEqual(result.isError, true);
        assert.deepEqual(JSON.parse(firstText(result)), {
          query: 'q',
          degraded: false,
          results: [{
            uri: HIT.uri,
            heading: HIT.heading,
            rank: HIT.rank,
            score: HIT.score,
            snippet: HIT.snippet,
            source: 'mlbb',
            project: 'mltrunk',
            scope: 'project',
          }],
          error: 'partial failure',
          partial: true,
          sources: ['mlbb', 'global'],
        });
      });
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('workspace DSH 超时且指定 source → 回退已有 KB 命中，不返回 isError', async () => {
    const dir = makeTempDir('mcp-ws-timeout-source-');
    try {
      await withMcp({
        workspaceAnswer: {
          async answerWorkspace() {
            return {
              query: 'q', text: '', answered: false, results: [HIT], degraded: false,
              timedOut: true, latencyMs: 30,
            };
          },
        },
      }, async ({ client }) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: 'q', workspace: dir, source: 'workspace' },
        });
        assert.notEqual(result.isError, true);
        assert.equal(JSON.parse(firstText(result)).results.length, 1);
      });
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('workspace runner 抛 WorkspaceInputError → isError；普通异常 / runner 缺失 → {query,degraded:true,results:[]}', async () => {
    const dir = makeTempDir('mcp-ws-errors-');
    try {
      await withMcp({
        workspaceAnswer: {
          async answerWorkspace() {
            throw new WorkspaceInputError('workspace 目录不存在或不是目录');
          },
        },
      }, async ({ client }) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: 'q', workspace: dir },
        });
        assert.equal(result.isError, true);
        assert.match(firstText(result), /workspace 参数无效：workspace 目录不存在或不是目录/);
      });

      await withMcp({
        workspaceAnswer: {
          async answerWorkspace() {
            throw new Error('dsh exploded');
          },
        },
      }, async ({ client }) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: 'q', workspace: dir },
        });
        assert.notEqual(result.isError, true);
        assert.deepEqual(JSON.parse(firstText(result)), { query: 'q', degraded: true, results: [] });
      });

      await withMcp({}, async ({ client }) => {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: 'q', workspace: dir },
        });
        assert.notEqual(result.isError, true);
        assert.deepEqual(JSON.parse(firstText(result)), { query: 'q', degraded: true, results: [] });
      });
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('T7 HTTP /mcp 与工厂一致 + 接入/工具表同步', () => {
  it('HTTP /mcp：只列 synaptex_answer；带 workspace 调用命中注入 workspaceAnswer', async () => {
    const dir = makeTempDir('mcp-ws-http-');
    const workspaceCalls: WorkspaceAnswerInput[] = [];
    const server = createHttpServer({
      gateway: makeGateway([]),
      config: defaultConfig(),
      log: null,
      answer: makeAnswerFor([]),
      workspaceAnswer: {
        async answerWorkspace(input) {
          workspaceCalls.push(input);
          return { query: input.query, text: 'HTTP 工作区答案', answered: true, results: [], degraded: false, latencyMs: 1 };
        },
      },
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const client = new Client({ name: 'synaptex-http-ws-test', version: '0.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
      await client.connect(transport);
      try {
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((tool) => tool.name), ['synaptex_answer']);
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '问题', workspace: dir },
        });
        assert.notEqual(result.isError, true);
        assert.equal(firstText(result), 'HTTP 工作区答案');
        assert.deepEqual(workspaceCalls, [{ query: '问题', workspace: path.resolve(dir) }]);
      } finally {
        await client.close();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanupTempDir(dir);
    }
  });

  it('项目接入 tools=[synaptex_answer]、提示词无 search/expand；概览手动接入只说明 synaptex_answer', () => {
    const home = makeTempDir('mcp-ws-home-');
    try {
      const view = buildMcpIntegrationView('http://127.0.0.1:4318/mcp/project', home, home);
      assert.deepEqual(view.server.tools, ['synaptex_answer', 'synaptex_project_configure']);
      assert.match(view.manual.prompt, /synaptex_answer/);
      assert.match(view.manual.prompt, /workspace/);
      assert.equal(view.manual.prompt.includes('synaptex_search'), false);
      assert.equal(view.manual.prompt.includes('synaptex_expand'), false);
      const html = readFileSync(path.join(WORKSPACE_ROOT, 'web', 'settings.html'), 'utf8');
      const toolsBlock = html.slice(html.indexOf('<section id="mcp"'), html.indexOf('<h3>客户端配置</h3>'));
      assert.match(toolsBlock, /synaptex_answer/);
      assert.match(toolsBlock, /绑定工作区/);
      assert.match(toolsBlock, /query/);
      assert.equal(toolsBlock.includes('synaptex_search'), false);
      assert.equal(toolsBlock.includes('synaptex_expand'), false);
    } finally {
      cleanupTempDir(home);
    }
  });
});
