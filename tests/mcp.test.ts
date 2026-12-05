import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp.js';
import type {
  AnswerRunner,
  GatewayRunner,
  KbSection,
  SearchContext,
  SearchHit,
  SearchResponse,
  SectionStore,
} from '../src/types.js';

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
  expandCalls: string[];
}

/** 用 in-memory transport 直连 MCP server，避免起子进程/stdio。 */
async function withMcp(
  run: (harness: Harness) => Promise<void>,
  searchImpl?: (query: string, topK?: number, context?: SearchContext) => Promise<SearchResponse>,
  answerEnabled = true,
): Promise<void> {
  const searchCalls: Harness['searchCalls'] = [];
  const answerCalls: Harness['answerCalls'] = [];
  const expandCalls: string[] = [];
  const gateway: GatewayRunner = {
    async search(query, topK, context) {
      searchCalls.push({ query, topK, context });
      if (searchImpl) return searchImpl(query, topK, context);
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
      expandCalls.push(uri);
      return uri === SECTION.uri ? [SECTION] : null;
    },
  };
  const answer: AnswerRunner | undefined = answerEnabled
    ? {
      async answer(query, topK, mode, context) {
        answerCalls.push({ query, topK, mode, context });
        return {
          query,
          answer: { points: [], citations: [], chars: 0, tokensEstimate: 0 },
          results: [],
          latencyMs: 1,
          degraded: false,
          mode: mode ?? 'fast',
        };
      },
    }
    : undefined;
  const server = createMcpServer({ gateway, sections, ...(answer ? { answer } : {}) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'synaptex-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await run({ client, searchCalls, answerCalls, expandCalls });
  } finally {
    await client.close();
    await server.close();
  }
}

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  return content?.[0]?.text ?? '';
}

test('MCP：工具清单与 project/scopes schema', async () => {
  await withMcp(async ({ client }) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      'synaptex_answer',
      'synaptex_expand',
      'synaptex_search',
    ]);

    const search = tools.find((tool) => tool.name === 'synaptex_search');
    assert.ok(search);
    const searchProps = search.inputSchema.properties as Record<string, any>;
    assert.equal(searchProps.project?.type, 'string');
    assert.equal(searchProps.scopes?.type, 'array');
    assert.deepEqual(searchProps.scopes?.items?.enum, ['project', 'global']);
    assert.deepEqual(search.inputSchema.required, ['query']);

    const answer = tools.find((tool) => tool.name === 'synaptex_answer');
    assert.ok(answer);
    const answerProps = answer.inputSchema.properties as Record<string, any>;
    assert.equal(answerProps.project?.type, 'string');
    assert.deepEqual(answerProps.scopes?.items?.enum, ['project', 'global']);

    // expand 不变：仍只有 uri/heading。
    const expand = tools.find((tool) => tool.name === 'synaptex_expand');
    assert.ok(expand);
    assert.deepEqual(Object.keys(expand.inputSchema.properties as object).sort(), ['heading', 'uri']);
  });
});

test('MCP synaptex_search：透传 project/scopes，单 source 输出保持旧形状', async () => {
  await withMcp(async ({ client, searchCalls }) => {
    const result = await client.callTool({
      name: 'synaptex_search',
      arguments: { query: '施法', topK: 3, project: '  mltrunk  ', scopes: ['global'] },
    });
    assert.equal(result.isError, undefined);
    assert.deepEqual(searchCalls, [
      { query: '施法', topK: 3, context: { project: 'mltrunk', scopes: ['global'] } },
    ]);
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
  });
});

test('MCP synaptex_search：多 source 输出携带 sources/partial 与命中归属', async () => {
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
    const result = await client.callTool({ name: 'synaptex_search', arguments: { query: 'q' } });
    const body = JSON.parse(firstText(result)) as Record<string, any>;
    assert.deepEqual(body.sources, ['mlbb', 'global']);
    assert.equal(body.partial, true);
    assert.equal(body.error, 'partial failure');
    assert.deepEqual(body.results, [{
      uri: SECTION.uri,
      heading: SECTION.heading,
      rank: 1,
      score: 0.9,
      snippet: '片段',
      source: 'mlbb',
      project: 'mltrunk',
      scope: 'project',
    }]);
  }, async (query) => ({
    query,
    results: [hit],
    latencyMs: 1,
    degraded: false,
    partial: true,
    error: 'partial failure',
    sources: ['mlbb', 'global'],
  }));
});

test('MCP synaptex_answer：透传 context，单 source 输出保持旧形状', async () => {
  await withMcp(async ({ client, answerCalls }) => {
    const result = await client.callTool({
      name: 'synaptex_answer',
      arguments: { query: 'q', mode: 'fast', project: 'p1', scopes: ['project'] },
    });
    assert.equal(answerCalls.length, 1);
    assert.equal(answerCalls[0]?.query, 'q');
    assert.equal(answerCalls[0]?.mode, 'fast');
    assert.deepEqual(answerCalls[0]?.context, { project: 'p1', scopes: ['project'] });
    assert.deepEqual(JSON.parse(firstText(result)), {
      query: 'q',
      answer: { points: [], citations: [], chars: 0, tokensEstimate: 0 },
      results: [],
      mode: 'fast',
      degraded: false,
    });
  });
});

test('MCP synaptex_answer：未配置 answer backend 返回 isError', async () => {
  await withMcp(async ({ client }) => {
    const result = await client.callTool({ name: 'synaptex_answer', arguments: { query: 'q' } });
    assert.equal(result.isError, true);
  }, undefined, false);
});

test('MCP synaptex_expand：按 uri+heading 返回正文，缺失返回 isError', async () => {
  await withMcp(async ({ client, expandCalls }) => {
    const found = await client.callTool({
      name: 'synaptex_expand',
      arguments: { uri: SECTION.uri, heading: SECTION.heading },
    });
    assert.equal(firstText(found), SECTION.text);

    const missing = await client.callTool({
      name: 'synaptex_expand',
      arguments: { uri: 'viking://kb/missing.md', heading: 'nope' },
    });
    assert.equal(missing.isError, true);
    assert.deepEqual(expandCalls, [SECTION.uri, 'viking://kb/missing.md']);
  });
});
