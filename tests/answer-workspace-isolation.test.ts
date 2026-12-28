/**
 * R5（CR-4）· workspace 并发请求隔离（行为级）：
 * 同时发起两个 WorkspaceAnswerService.answerWorkspace —— 一个命中组 A、一个未映射；
 * 用 barrier 让两个 DSH agent 真正重叠，断言 kbContext / workspace / 工具注册集合 / keep-set /
 * gateway 检索 context 与结果互不串。
 * 全部离线（fake gateway/detector/DSH runtime）；临时目录只用 makeTempDir。
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DshAnswerer } from '../src/answer/dsh-answerer.js';
import { WorkspaceAnswerService } from '../src/answer/workspace.js';
import type {
  GatewayRunner,
  KbSourceConfig,
  SearchContext,
  SearchResponse,
  SectionStore,
  WorkspaceAnswerResult,
} from '../src/types.js';
import type { CodeGraphDetector } from '../src/workspace/detect.js';
import { WorkspacesStore } from '../src/workspace/store.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

function sourceConfig(id: string, scope: 'project' | 'global' = 'project'): KbSourceConfig {
  return {
    id,
    baseUrl: `http://127.0.0.1:1/${id}`,
    kbUri: `viking://kb/${id}`,
    project: 'p',
    scope,
    enabled: true,
  };
}

interface SessionRecord {
  sessionId: string;
  defs: Map<string, any>;
  deny: string[];
  followupText: string;
}

interface ConcurrentDshHarness {
  runtime: any;
  sessions: Map<string, SessionRecord>;
  defsBySession: Map<string, Record<string, any>>;
}

/**
 * 并发安全的假 DSH runtime：
 * - agents.create 用 barrier 等两个请求都到达后才继续（保证真正并发重叠）；
 * - 每个 session 独立 defs / deny / followup；
 * - followup 同步 emit assistant/message（只投给对应 sessionId 的监听器）。
 */
function makeConcurrentHarness(expectedConcurrent: number): ConcurrentDshHarness {
  const sessions = new Map<string, SessionRecord>();
  const listeners = new Set<(session: { id: string }, event: unknown) => void>();
  let arrived = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const emit = (sessionId: string, event: unknown): void => {
    for (const listener of listeners) listener({ id: sessionId }, event);
  };
  const runtime = {
    ctx: {
      get: (name: string) => {
        if (name !== 'agents') return undefined;
        return {
          async create(createOptions: any) {
            arrived += 1;
            if (arrived >= expectedConcurrent) release();
            await barrier;
            const sessionId = String(createOptions.sessionId);
            const defs = new Map<string, any>();
            const deny: string[] = [];
            const record: SessionRecord = { sessionId, defs, deny, followupText: '' };
            sessions.set(sessionId, record);
            const agentCtx = {
              tools: {
                register(def: any) {
                  defs.set(def.name, def);
                },
                schemas() {
                  return [...defs.keys(), 'global_tool'].map((name) => ({ name }));
                },
                restrict(options: { deny?: string[] }) {
                  deny.push(...(options?.deny ?? []));
                },
              },
            };
            if (typeof createOptions.setup === 'function') await createOptions.setup(agentCtx);
            return {
              agent: {
                followup(message: any) {
                  record.followupText = message?.content?.[0]?.text ?? '';
                  const query = /问题：([^\n]+)/.exec(record.followupText)?.[1] ?? '';
                  emit(sessionId, {
                    type: 'assistant/message',
                    data: { message: { content: [{ type: 'text', text: `ANSWER:${query}` }] } },
                  });
                },
                whenIdle() {
                  return Promise.resolve();
                },
              },
              async dispose() {
                return undefined;
              },
            };
          },
        };
      },
      on: (_event: string, handler: (session: { id: string }, event: unknown) => void) => {
        listeners.add(handler);
        return () => {
          listeners.delete(handler);
        };
      },
    },
    async dispose() {
      return undefined;
    },
  };
  const defsBySession = new Map<string, Record<string, any>>();
  return {
    runtime,
    sessions,
    defsBySession,
  };
}

describe('R5 workspace 并发请求隔离（行为级）', () => {
  it('两请求并发：kbContext/workspace/注册工具/keep-set/gateway 检索互不串', async () => {
    const root = makeTempDir('answer-ws-isolation-');
    try {
      const dirA = path.join(root, 'proj-a');
      const dirB = path.join(root, 'proj-b');
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      const storeFile = path.join(root, 'workspaces.json');
      writeFileSync(storeFile, `${JSON.stringify({
        version: 1,
        workspaces: [{ path: dirA, group: 'ga' }],
      }, null, 2)}\n`, 'utf8');
      const store = new WorkspacesStore({ file: storeFile });

      const gatewayCalls: Array<{ query: string; context?: SearchContext }> = [];
      const gateway: GatewayRunner = {
        async search(query, _topK, context): Promise<SearchResponse> {
          gatewayCalls.push({ query, context });
          const group = context?.workspaceScope?.sourceIds[0];
          return {
            query,
            results: group === undefined ? [] : [{
              uri: `viking://kb/${group}/s1`,
              heading: 'H',
              rank: 1,
              score: 0.9,
              lexical: 0.5,
              snippet: `SNIP-${group}`,
            }],
            latencyMs: 1,
            degraded: false,
          };
        },
      };
      const checkStatusCalls: Array<{ workspace: string; budget?: number }> = [];
      const detector: CodeGraphDetector = {
        locate: () => ({ command: 'codegraph', args: [] }),
        getCached: () => undefined,
        detect: async (workspace) => ({ available: workspace === dirA, checkedAt: 1 }),
        checkStatus: async (workspace, budget) => {
          checkStatusCalls.push({ workspace, ...(budget === undefined ? {} : { budget }) });
          return { available: workspace === dirA, checkedAt: 1 };
        },
        ensureFresh: async (workspace, budget) => {
          checkStatusCalls.push({ workspace, ...(budget === undefined ? {} : { budget }) });
          return { available: workspace === dirA, checkedAt: 1 };
        },
        invalidate: () => undefined,
      };

      const harness = makeConcurrentHarness(2);
      const answerer = new DshAnswerer({
        boot: async () => harness.runtime,
        provider: 'litllm',
        model: 'deepseek-flash',
        useTools: true,
        gateway,
        sections: { getSections: () => null } as unknown as SectionStore,
        log: () => undefined,
      });

      const service = new WorkspaceAnswerService({
        gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('ga'), sourceConfig('gb', 'global')],
        codeGraph: detector,
        codeGraphBackend: {
          search: async () => ({ ok: true as const, text: '{"results":[],"truncated":false}' }),
          read: async () => ({ ok: true as const, text: 'code' }),
        },
        grepBackend: {
          grep: async () => ({ ok: true as const, text: '{"matches":[],"truncated":false}' }),
        },
        dsh: answerer,
        maxAnswerChars: 900,
        timeoutMs: 5000,
        log: () => undefined,
      });

      const [resultA, resultB] = await Promise.all([
        service.answerWorkspace({ query: 'qa', workspace: dirA }),
        service.answerWorkspace({ query: 'qb', workspace: dirB }),
      ]) as [WorkspaceAnswerResult, WorkspaceAnswerResult];

      // 结果不串：各自回答对应问题；A 命中 KB，B 未命中不查 KB。
      assert.equal(resultA.answered, true);
      assert.equal(resultA.text, 'ANSWER:qa');
      assert.equal(resultB.answered, true);
      assert.equal(resultB.text, 'ANSWER:qb');
      assert.equal(gatewayCalls.length, 1, '两个请求合计只应发生一次 KB 检索（仅命中组 A）');
      assert.equal(gatewayCalls[0]?.query, 'qa');
      assert.deepEqual(gatewayCalls[0]?.context, {
        workspaceScope: { sourceIds: ['ga'], includeGlobal: true },
        federation: false,
      });

      // 两个 session 都真实到达（并发重叠由 barrier 保证）。
      assert.equal(harness.sessions.size, 2);
      const allSessions = [...harness.sessions.values()];
      const sessionA = allSessions.find((session) => session.followupText.includes('问题：qa'));
      const sessionB = allSessions.find((session) => session.followupText.includes('问题：qb'));
      assert.ok(sessionA, '缺少 A 的 session');
      assert.ok(sessionB, '缺少 B 的 session');

      // A：命中组 + CodeGraph 可用 → KB 工具 + 代码工具都注册，且 prompt 带 A 的 KB seed。
      assert.deepEqual([...sessionA.defs.keys()].sort(), [
        'code_grep',
        'codegraph_read',
        'codegraph_search',
        'knowledge_expand',
        'knowledge_search',
      ]);
      assert.match(sessionA.followupText, /SNIP-ga/);

      // B：未映射 + CodeGraph 不可用 → 只注册 code_grep，不出现任何 knowledge_* / codegraph_*。
      assert.deepEqual([...sessionB.defs.keys()], ['code_grep']);
      assert.match(sessionB.followupText, /没有 KB 可用/);
      assert.equal(sessionB.followupText.includes('SNIP-ga'), false);

      // keep-set 不串：每个 session 的 deny 只含其它全局工具，不含本 session 自己注册的 scoped 工具。
      assert.deepEqual(sessionB.deny, ['global_tool']);
      assert.ok(sessionA.deny.includes('global_tool'));
      for (const name of sessionA.defs.keys()) {
        assert.equal(sessionA.deny.includes(name), false, `${name} 不得被 A 的 keep-set deny`);
      }
      for (const name of sessionB.defs.keys()) {
        assert.equal(sessionB.deny.includes(name), false, `${name} 不得被 B 的 keep-set deny`);
      }

      // A 的 knowledge_search 闭包只带 A 的 kbContext（不串 B 的 undefined）。
      const payload = await sessionA.defs.get('knowledge_search').execute({ query: 'probe-a', topK: 2 }) as string;
      const parsed = JSON.parse(payload) as { results: Array<{ uri: string }> };
      assert.equal(parsed.results[0]?.uri, 'viking://kb/ga/s1');
      assert.equal(gatewayCalls.length, 2);
      assert.deepEqual(gatewayCalls[1]?.context, {
        workspaceScope: { sourceIds: ['ga'], includeGlobal: true },
        federation: false,
      });

      // detector.checkStatus 入参各是本请求 workspace，且带剩余预算。
      assert.deepEqual(
        checkStatusCalls.map((call) => call.workspace).sort(),
        [dirA, dirB].sort(),
      );
      for (const call of checkStatusCalls) {
        assert.equal(typeof call.budget, 'number');
        assert.ok((call.budget ?? 0) > 0);
      }
    } finally {
      cleanupTempDir(root);
    }
  });
});
