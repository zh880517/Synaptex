import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp.js';
import type {
  AnswerRunner,
  AnswerResult,
  GatewayRunner,
  KbSection,
  SearchContext,
  SearchHit,
  SearchResponse,
  SectionStore,
  WorkspaceAnswerRequest,
  WorkspaceAnswerResult,
} from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const SECTION: KbSection = {
  uri: 'viking://kb/A.md',
  heading: '技能施法主链路',
  level: 2,
  text: '完整 section 正文',
};

interface Harness {
  client: Client;
  searchCalls: Array<{ query: string; topK?: number; context?: SearchContext }>;
  answerCalls: Array<{ query: string; topK?: number; mode?: string; context?: SearchContext }>;
  workspaceCalls: WorkspaceAnswerRequest[];
}

interface HarnessOptions {
  searchImpl?: (query: string, topK?: number, context?: SearchContext) => Promise<SearchResponse>;
  answerEnabled?: boolean;
  points?: string[];
  resultOverride?: Partial<AnswerResult>;
  workspaceImpl?: (request: WorkspaceAnswerRequest) => Promise<WorkspaceAnswerResult>;
  resolveGroup?: (workspace: string) => string | undefined;
}

/** 用 in-memory transport 直连 MCP server，避免起子进程/stdio。 */
async function withMcp(run: (harness: Harness) => Promise<void>, options: HarnessOptions = {}): Promise<void> {
  const searchCalls: Harness['searchCalls'] = [];
  const answerCalls: Harness['answerCalls'] = [];
  const workspaceCalls: WorkspaceAnswerRequest[] = [];
  const gateway: GatewayRunner = {
    async search(query, topK, context) {
      searchCalls.push({ query, topK, context });
      if (options.searchImpl) return options.searchImpl(query, topK, context);
      return {
        query,
        results: [{ uri: SECTION.uri, heading: SECTION.heading, rank: 1, score: 0.9, lexical: 0.5, snippet: '片段' }],
        latencyMs: 3,
        degraded: false,
      };
    },
  };
  const sections: SectionStore = {
    getSections(uri) {
      return uri === SECTION.uri ? [SECTION] : null;
    },
  };
  const answer: AnswerRunner | undefined = options.answerEnabled === false
    ? undefined
    : {
      async answer(query, topK, mode, context) {
        answerCalls.push({ query, topK, mode, context });
        return {
          query,
          answer: {
            points: (options.points ?? []).map((text) => ({ text, citations: [] })),
            citations: [],
            chars: (options.points ?? []).reduce((sum, text) => sum + text.length, 0),
            tokensEstimate: 1,
          },
          results: [],
          latencyMs: 1,
          degraded: false,
          mode: mode ?? 'fast',
          ...(options.resultOverride ?? {}),
        };
      },
    };
  const server = createMcpServer({
    gateway,
    sections,
    ...(answer === undefined ? {} : { answer }),
    ...(options.workspaceImpl === undefined
      ? {}
      : {
        workspaceAnswer: {
          async answerWorkspace(request: WorkspaceAnswerRequest): Promise<WorkspaceAnswerResult> {
            workspaceCalls.push(request);
            return options.workspaceImpl!(request);
          },
        },
      }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'synaptex-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await run({ client, searchCalls, answerCalls, workspaceCalls });
  } finally {
    await client.close();
    await server.close();
  }
}

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  return content?.[0]?.text ?? '';
}

test('MCP：工具清单只保留 synaptex_answer，schema 含可选 workspace 且保留旧参数', async () => {
  await withMcp(async ({ client }) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['synaptex_answer']);
    assert.equal(tools.some((tool) => tool.name === 'synaptex_search'), false);
    assert.equal(tools.some((tool) => tool.name === 'synaptex_expand'), false);

    const answer = tools[0];
    assert.ok(answer);
    const props = answer.inputSchema.properties as Record<string, any>;
    assert.equal(props.query?.type, 'string');
    assert.equal(props.workspace?.type, 'string');
    assert.equal(props.project?.type, 'string');
    assert.deepEqual(props.scopes?.items?.enum, ['project', 'global']);
    assert.deepEqual(props.mode?.enum, ['fast', 'deep', 'auto']);
    assert.deepEqual(answer.inputSchema.required, ['query'], '只有 query 必填，workspace 非必填');
    assert.equal(props.federation, undefined, 'MCP 不再暴露 federation 参数');
  });
});

test('MCP synaptex_answer：透传参数并把 points 用换行连接为纯文本（无 KB results/citations）', async () => {
  await withMcp(async ({ client, answerCalls }) => {
    const result = await client.callTool({
      name: 'synaptex_answer',
      arguments: { query: 'q', mode: 'fast', topK: 3, project: ' p1 ', scopes: ['project'] },
    });
    assert.equal(result.isError, undefined);
    assert.equal(answerCalls.length, 1);
    assert.equal(answerCalls[0]?.query, 'q');
    assert.equal(answerCalls[0]?.mode, 'fast');
    assert.equal(answerCalls[0]?.topK, 3);
    assert.deepEqual(answerCalls[0]?.context, { project: 'p1', scopes: ['project'], federation: false });
    assert.equal(firstText(result), '第一条要点\n第二条要点');
  }, { points: ['第一条要点', '第二条要点'] });
});

test('MCP synaptex_answer：points 为空时回退 KB 命中 JSON（多 source 归属 + partial/sources/error，无 toolRefs/federation）', async () => {
  const hit: SearchHit = {
    uri: SECTION.uri,
    heading: SECTION.heading,
    rank: 1,
    score: 0.9,
    lexical: 0.5,
    snippet: '片段',
    source: 'mlbb',
    project: 'mltrunk',
    scope: 'project',
  };
  await withMcp(async ({ client }) => {
    const result = await client.callTool({ name: 'synaptex_answer', arguments: { query: 'q' } });
    const body = JSON.parse(firstText(result)) as Record<string, any>;
    assert.deepEqual(body, {
      query: 'q',
      degraded: false,
      results: [{
        uri: SECTION.uri,
        heading: SECTION.heading,
        rank: 1,
        score: 0.9,
        snippet: '片段',
        source: 'mlbb',
        project: 'mltrunk',
        scope: 'project',
      }],
      error: 'partial failure',
      partial: true,
      sources: ['mlbb', 'global'],
    });
    assert.equal('toolRefs' in body, false);
    assert.equal('federation' in body, false);
  }, {
    points: [],
    resultOverride: {
      results: [hit],
      partial: true,
      error: 'partial failure',
      sources: ['mlbb', 'global'],
    },
  });
});

test('MCP synaptex_answer：未配置 answer backend 时回退 KB 命中 JSON（不再 isError）', async () => {
  await withMcp(async ({ client, searchCalls }) => {
    const result = await client.callTool({
      name: 'synaptex_answer',
      arguments: { query: '施法', topK: 2, project: '  mltrunk  ' },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(searchCalls, [{ query: '施法', topK: 2, context: { project: 'mltrunk', federation: false } }]);
    assert.deepEqual(JSON.parse(firstText(result)), {
      query: '施法',
      degraded: false,
      results: [{
        uri: SECTION.uri,
        heading: SECTION.heading,
        rank: 1,
        score: 0.9,
        snippet: '片段',
      }],
    });
  }, { answerEnabled: false });
});

test('MCP synaptex_answer：无 answer backend 且 KB 空结果 → {query,degraded:false,results:[]}', async () => {
  await withMcp(async ({ client, searchCalls }) => {
    const result = await client.callTool({ name: 'synaptex_answer', arguments: { query: '空' } });
    assert.notEqual(result.isError, true);
    assert.match(firstText(result), /"results":\[\]/);
    assert.deepEqual(JSON.parse(firstText(result)), { query: '空', degraded: false, results: [] });
    assert.deepEqual(searchCalls[0]?.context, { federation: false });
  }, {
    answerEnabled: false,
    searchImpl: async (query) => ({ query, results: [], latencyMs: 1, degraded: false }),
  });
});

test('MCP synaptex_search / synaptex_expand 已从工具面移除（调用返回工具错误）', async () => {
  await withMcp(async ({ client, searchCalls }) => {
    const search = await client.callTool({ name: 'synaptex_search', arguments: { query: 'q' } });
    assert.equal(search.isError, true);
    assert.match(firstText(search), /synaptex_search/);
    const expand = await client.callTool({
      name: 'synaptex_expand',
      arguments: { uri: SECTION.uri, heading: SECTION.heading },
    });
    assert.equal(expand.isError, true);
    assert.match(firstText(expand), /synaptex_expand/);
    assert.deepEqual(searchCalls, []);
  });
});

test('MCP synaptex_answer 带 workspace：非法路径 isError 不进入流程；合法路径透传规范化 workspace', async () => {
  const dir = makeTempDir('mcp-workspace-');
  try {
    const workspaceImpl = async (request: WorkspaceAnswerRequest): Promise<WorkspaceAnswerResult> => ({
      query: request.query,
      answered: true,
      text: '工作区最终答案',
      results: [],
      degraded: false,
      latencyMs: 1,
    });
    await withMcp(async ({ client, workspaceCalls, answerCalls }) => {
      const invalid = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: 'q', workspace: 'relative/path' },
      });
      assert.equal(invalid.isError, true);
      assert.match(firstText(invalid), /绝对路径|workspace/);
      assert.equal(workspaceCalls.length, 0);

      const missing = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: 'q', workspace: path.join(dir, 'not-exists') },
      });
      assert.equal(missing.isError, true);
      assert.equal(workspaceCalls.length, 0);

      const valid = await client.callTool({
        name: 'synaptex_answer',
        arguments: { query: 'q', workspace: `${dir}${path.sep}` },
      });
      assert.notEqual(valid.isError, true);
      assert.equal(firstText(valid), '工作区最终答案');
      assert.equal(workspaceCalls.length, 1);
      assert.equal(workspaceCalls[0]?.workspace, path.resolve(dir));
      assert.equal(workspaceCalls[0]?.query, 'q');
      assert.equal(answerCalls.length, 0, '带 workspace 不走旧 answer()');
    }, { workspaceImpl });
  } finally {
    cleanupTempDir(dir);
  }
});
