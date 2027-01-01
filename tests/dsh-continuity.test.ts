import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DshAnswerer } from '../src/answer/dsh-answerer.js';
import { AnswerEvidence, verifyEvidence } from '../src/answer/workspace-cache.js';
import { WorkspaceConversations, type Conversation } from '../src/answer/dsh-continuity.js';
import { parseRgJsonOutput } from '../src/workspace/grep.js';
import { createCodeGraphDetector } from '../src/workspace/detect.js';

function fixture(t: TestContext) {
  const events = new Set<(session: { id: string }, event: unknown) => void>();
  const disposed: number[] = [];
  let created = 0;
  const data = { tokens: 500, turn: 0, fail: false, code: 'one' };
  const revision = new AbortController();
  const dsh = new DshAnswerer({
    boot: async () => ({
      async dispose() {},
      ctx: {
        on(_name: string, handler: any) { events.add(handler); return () => events.delete(handler); },
        get: () => ({ async create(options: any) {
          const id = ++created;
          const tools = new Map<string, any>();
          await options.setup({ tools: {
            register(tool: any) { assert.ok(!tools.has(tool.name)); tools.set(tool.name, tool); },
            // DSH 0.4 exposes the registry through getAll().
            getAll() { return [...tools.keys()].map(name => ({ name })); },
          } });
          let round = 0;
          return {
            async dispose() { disposed.push(id); },
            agent: {
              followup() { round++; },
              async whenIdle() {
                if (data.fail) throw Error('failed');
                const search = tools.get('knowledge_search');
                // 同一个查询连续多轮都要用本轮临时工具与预算。
                const hit = JSON.parse(await search.execute({ query: 'same' })).results[0];
                const text = [id, round, hit.snippet].join('/');
                for (const emit of events) emit({ id: options.sessionId }, {
                  type: 'assistant/message', data: {
                    usage: data.tokens ? { inputTokens: data.tokens, outputTokens: 12 } : undefined,
                    message: { content: [{ type: 'text', text }] },
                  },
                });
              },
            },
          };
        } }),
      },
    }),
  });
  t.after(() => dsh.dispose());
  const ask = (key = 'a', topic = 'first.md', followup = false, checkCode = false) => {
    const turn = ++data.turn;
    const evidence = new AnswerEvidence();
    const expected = data.code;
    if (checkCode) evidence.checks.push(async () => expected === data.code);
    return dsh.answerWorkspace({
      workspace: '/ws', query: 'question', kbEnabled: true, kbContext: { federation: false },
      seeds: topic ? [{ uri: topic, heading: 'H', text: 'evidence' }] : [],
      detector: createCodeGraphDetector(), codeGraphAvailable: false,
      continuity: { key, revision: revision.signal, evidence, followup },
      documentGateway: { async search(query) {
        return { query, degraded: false, latencyMs: 1, results: [
          { uri: 'doc', heading: 'H', snippet: String(turn), rank: 1, lexical: 1, score: 1 },
        ] };
      } },
    });
  };
  return { data, ask, disposed, revision, dsh };
}

test('大工作区复核按固定文件顺序截断，限制并发数，保留后段变更检测', async () => {
  const row = (name: string) => JSON.stringify({ type: 'match', data: {
    path: { text: name }, lines: { text: 'found' }, line_number: 1,
  } });
  const lines = ['c.cs', 'b.cs', 'a.cs'].map(row);
  const first = parseRgJsonOutput(lines.join('\n'), 2, 0);
  assert.deepEqual(first, parseRgJsonOutput(lines.reverse().join('\n'), 2, 0));
  assert.equal(first.matches[0]?.file, 'a.cs');
  let active = 0, peak = 0;
  const checks = Array.from({ length: 11 }, (_, n) => async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return n !== 10;
  });
  assert.equal(await verifyEvidence(checks, new AbortController().signal, Date.now() + 1000), false);
  assert.equal(peak, 3);
});

test('工作区证据后端抛异常时释放 pending 并标记为不可复用', async () => {
  const evidence = new AnswerEvidence();
  const backend = evidence.graph({
    async search() {
      throw new Error('backend exploded');
    },
    async read() {
      throw new Error('unused');
    },
  });

  await assert.rejects(backend.search('/workspace', { query: 'q', limit: 1 }), /backend exploded/);
  assert.equal(evidence.settled, true);
  assert.equal(evidence.complete(false), false);
});

test('复用空闲会话时 invoke 抛异常也释放已 detach 的 agent', async () => {
  const conversations = new WorkspaceConversations();
  const revision = new AbortController();
  const evidence = new AnswerEvidence();
  let disposed = 0;
  const input = {
    key: 'same', revision: revision.signal, evidence, followup: true,
  } as const;
  const base = {
    query: 'q', workspace: '/ws', kbEnabled: false, seeds: [],
    detector: createCodeGraphDetector(), codeGraphAvailable: false,
    continuity: input,
  } as any;
  const setup = async () => undefined;
  const log = () => undefined;
  await conversations.run(base, setup, 'prompt', Date.now() + 1_000, log, async (chat?: Conversation) => {
    chat!.handle = { agent: { followup() {}, async whenIdle() {} }, dispose: async () => { disposed++; } };
    return 'ok';
  });
  await assert.rejects(
    conversations.run(base, setup, 'prompt', Date.now() + 1_000, log, async () => { throw new Error('invoke failed'); }),
    /invoke failed/,
  );
  assert.equal(disposed, 1);
  await conversations.dispose();
  assert.equal(disposed, 1);
});

test('同主题复用 agent 并更新工具，空召回追问可续聊，切换主题或聊天隔离，文档失效释放', async t => {
  const { ask, revision, disposed } = fixture(t);
  assert.equal(await ask(), '1/1/1');
  assert.equal(await ask(), '1/2/2');
  assert.equal(await ask('a', '', true), '1/3/3');
  assert.equal(await ask('b'), '2/1/4');
  assert.equal(await ask('a', 'other.md'), '3/1/5');
  assert.deepEqual(disposed, [1]);
  revision.abort();
  assert.deepEqual(disposed, [1, 2, 3]);
});

test('超过 400K、用量缺失、下一轮提示无法放入时均重新创建 DSH 会话', async t => {
  const { ask, data, disposed } = fixture(t);
  data.tokens = 400_001;
  assert.equal(await ask(), '1/1/1');
  data.tokens = 0;
  assert.equal(await ask(), '2/1/2');
  data.tokens = 399_980;
  assert.equal(await ask(), '3/1/3');
  data.tokens = 100;
  assert.equal(await ask(), '4/1/4');
  assert.deepEqual(disposed, [1, 2, 3]);
});

test('历史代码变更、生成失败均丢弃旧会话，空闲 agent 在服务释放时关闭', async t => {
  const { ask, data, disposed, dsh } = fixture(t);
  assert.equal(await ask('a', 'first.md', false, true), '1/1/1');
  assert.equal(await ask(), '1/2/2');
  data.code = 'two';
  assert.equal(await ask(), '2/1/3');
  data.fail = true;
  await assert.rejects(ask(), /failed/);
  data.fail = false;
  assert.equal(await ask(), '3/1/5');
  await dsh.dispose();
  assert.deepEqual(disposed, [1, 2, 3]);
});

test('同聊天并发请求用独立临时 agent，不覆盖正在生成的会话', async t => {
  const { ask, disposed } = fixture(t);
  const results = await Promise.all([ask(), ask()]);
  assert.deepEqual(results, ['1/1/1', '2/1/2']);
  assert.deepEqual(disposed, [2]);
  assert.equal(await ask(), '1/2/3');
});
