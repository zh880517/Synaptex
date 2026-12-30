import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildWorkspacePrompt, DshAnswerer } from '../src/answer/dsh-answerer.js';
import type { GatewayRunner } from '../src/types.js';
import { createCodeGraphDetector } from '../src/workspace/detect.js';

test('文档工作区只注册当前文档库的检索与展开，并遵守快速校验预算', async () => {
  const uri = 'markdown://workspace/docs/design.md';
  const kbContext = { workspaceScope: { sourceIds: ['workspace'], includeGlobal: false } };
  const documentGateway: GatewayRunner = {
    async search(query, _topK, context) {
      assert.equal(context, kbContext);
      return {
        query, latencyMs: 0, degraded: false,
        results: [{ uri, heading: '存储', sectionId: 'v.0', snippet: 'local', score: 1, rank: 1, lexical: 1 }],
      };
    },
    sectionsFor(context) {
      assert.equal(context, kbContext);
      return { getSections: path => path === uri
        ? [{ uri, heading: '存储', sectionId: 'v.0', text: 'local details', level: 2 }]
        : null };
    },
  };
  const tools = new Map<string, { execute(input: unknown): Promise<string> }>();
  let prompt = '';
  let inputTokens = 100_000;
  let overLimit = 0;
  let denied: string[] = [];
  let emit: (session: { id: string }, event: unknown) => void;
  const answerer = new DshAnswerer({
    gateway: { search: async () => assert.fail('调用全局知识库') },
    sections: { getSections: () => assert.fail('读取全局章节') },
    boot: async () => ({
      async dispose() {},
      ctx: {
        on(_event: string, handler: typeof emit) { emit = handler; },
        get: () => ({
          async create(options: any) {
            await options.setup({ tools: {
              register(def: any) { tools.set(def.name, def); },
              schemas: () => [...tools.keys(), 'code_grep', 'global_tool'].map(name => ({ name })),
              restrict(opts: { deny: string[] }) { denied = opts.deny; },
            } });
            return { agent: {
              async whenIdle() {},
              followup(message: any) {
                prompt = message.content[0].text;
                for (const n of [inputTokens, 50_000]) emit({ id: options.sessionId }, {
                  type: 'assistant/message',
                  data: { usage: { inputTokens: n, cacheReadTokens: 200_000, cacheWriteTokens: 100_000,
                    outputTokens: 5000 }, message: { content: [] } },
                });
                emit({ id: options.sessionId }, {
                  type: 'assistant/message',
                  data: { message: { content: [{ type: 'text', text: '回答' }] } },
                });
              },
            } };
          },
        }),
      },
    }),
  });
  try {
    const input = {
      query: '存储策略', workspace: '/ws', kbEnabled: true, kbContext, documentGateway,
      detector: createCodeGraphDetector(), codeGraphAvailable: true,
      onIncomplete: () => { overLimit++; },
      seeds: [{ uri, heading: '存储', text: '示例正文' }],
    };
    await assert.rejects(answerer.answerWorkspace({ ...input, kbContext: undefined }), /检索上下文/);
    await answerer.answerWorkspace(input);
    assert.equal(overLimit, 0, '单步恰好 400K，不累计各步用量');
    inputTokens++;
    await answerer.answerWorkspace(input);
    assert.equal(overLimit, 1, '任一步超过 400K，禁止复用');
    assert.deepEqual([...tools.keys()], ['knowledge_search', 'knowledge_expand']);
    assert.deepEqual(denied, ['code_grep', 'global_tool']);
    assert.doesNotMatch(prompt, /codegraph|code_grep|代码工具/i);
    assert.match(prompt, /示例正文/);
    assert.match(prompt, /相对路径和章节标题/);
    const search = (query: string) => tools.get('knowledge_search')!.execute({ query });
    const result = JSON.parse(await search('存储')).results[0];
    assert.equal(result.heading, '存储 ⟦v.0⟧');
    assert.equal(await tools.get('knowledge_expand')!.execute(result), 'local details');
    for (const q of ['a', 'b', 'c']) await search(q);
    const exhausted = JSON.parse(await search('d')) as { error?: string };
    assert.equal(exhausted.error, 'BUDGET_EXCEEDED');
  } finally {
    await answerer.dispose();
  }
});

test('文档工作区空召回时允许补查，保留字数上限和证据不足提示', () => {
  const prompt = buildWorkspacePrompt({ query: 'q', kbEnabled: true, documentsOnly: true, maxAnswerChars: 120 });
  assert.match(prompt, /暂无命中，可用 knowledge_search/);
  assert.match(prompt, /不足时明确说明/);
  assert.match(prompt, /120 字符/);
  assert.doesNotMatch(prompt, /代码工具|codegraph|code_grep/i);
});
