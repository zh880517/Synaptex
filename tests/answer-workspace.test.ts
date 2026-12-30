/**
 * T6 · workspace 编排 / DSH workspace 流程 / AnswerService 集成（plan.md §3.6 / 测试清单 T6）。
 * 全部离线：fake gateway/detector/dsh/DSH runtime；临时目录只用 makeTempDir。
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AnswerService } from '../src/answer/service.js';
import { DshAnswerer, buildWorkspacePrompt } from '../src/answer/dsh-answerer.js';
import { WorkspaceAnswerService } from '../src/answer/workspace.js';
import type { WorkspaceDshInput, WorkspaceDshRunner } from '../src/answer/types.js';
import type { AnswerSection } from '../src/answer/distill.js';
import { defaultConfig } from '../src/config.js';
import { createHttpServer } from '../src/server/index.js';
import { WORKSPACE_ROOT } from './helpers/tmp.js';
import type {
  AnswerDigest,
  AnswerRunner,
  GatewayRunner,
  KbSection,
  KbSourceConfig,
  SearchContext,
  SearchHit,
  SearchResponse,
  SectionStore,
  WorkspaceAnswerRunner,
} from '../src/types.js';
import { WorkspacesStore, WorkspaceInputError } from '../src/workspace/store.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { readFileSync } from 'node:fs';
import { WORKSPACE_ANSWER_TIMEOUT_MS } from '../src/answer/defaults.js';

const EMPTY_DIGEST: AnswerDigest = { points: [], citations: [], chars: 0, tokensEstimate: 0 };

function hit(uri: string, score = 0.9): SearchHit {
  return { uri, heading: 'H', rank: 1, score, lexical: 0.5, snippet: 'SNIP' };
}

function sourceConfig(id: string, scope: 'project' | 'global' = 'project'): KbSourceConfig {
  return { id, baseUrl: `http://127.0.0.1:1/${id}`, kbUri: `viking://kb/${id}`, project: 'p', scope, enabled: true };
}

function makeStoreWith(dir: string, mappings: Array<{ path: string; group: string }>): WorkspacesStore {
  const file = path.join(dir, 'workspaces.json');
  writeFileSync(file, `${JSON.stringify({ version: 1, workspaces: mappings }, null, 2)}\n`, 'utf8');
  return new WorkspacesStore({ file });
}

function fakeGateway(response: SearchResponse | (() => Promise<SearchResponse>)): {
  gateway: GatewayRunner;
  calls: Array<{ query: string; topK?: number; context?: SearchContext }>;
} {
  const calls: Array<{ query: string; topK?: number; context?: SearchContext }> = [];
  const gateway: GatewayRunner = {
    async search(query, topK, context) {
      calls.push({ query, topK, context });
      if (typeof response === 'function') return await response();
      return response;
    },
  };
  return { gateway, calls };
}

function fakeDetector(status: { available: boolean; cliVersion?: string; indexState?: string; checkedAt?: number; lastError?: string } = { available: true }) {
  const calls: string[] = [];
  const invalidated: string[] = [];
  const detector = {
    locate: () => ({ command: 'codegraph', args: [] }),
    getCached: () => undefined,
    detect: async () => ({ ...status, checkedAt: status.checkedAt ?? 1 }),
    checkStatus: async (workspace: string) => {
      calls.push(workspace);
      if (status.available === false && status.lastError === '__throw__') throw new Error('detect boom');
      return { ...status, checkedAt: status.checkedAt ?? 1 };
    },
    ensureFresh: async (workspace: string) => {
      calls.push(workspace);
      if (status.available === false && status.lastError === '__throw__') throw new Error('detect boom');
      return { ...status, checkedAt: status.checkedAt ?? 1 };
    },
    invalidate: (workspace: string) => {
      invalidated.push(workspace);
    },
  };
  return { detector: detector as unknown as import('../src/workspace/detect.js').CodeGraphDetector, calls, invalidated };
}

async function withDir<T>(prefix: string, run: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = makeTempDir(prefix);
  try {
    return await run(dir);
  } finally {
    cleanupTempDir(dir);
  }
}

describe('T6 WorkspaceAnswerService：KB 范围与流程', () => {
  it('关闭 DSH 时直接返回 KB 回退结果，不检查 CodeGraph 或调用 DSH', async () => {
    await withDir('answer-ws-no-dsh-', async (dir) => {
      const store = makeStoreWith(dir, [{ path: dir, group: 'g' }]);
      const gw = fakeGateway({
        query: 'q', results: [hit('viking://kb/s1')], latencyMs: 1, degraded: false,
      });
      const detector = fakeDetector({ available: true });
      let dshCalls = 0;
      const service = new WorkspaceAnswerService({
        gateway: gw.gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: detector.detector,
        dsh: { async answerWorkspace() { dshCalls += 1; return 'unexpected'; } },
        useDsh: false,
      });
      const result = await service.answerWorkspace({ query: 'q', workspace: dir });
      assert.equal(result.answered, false);
      assert.equal(result.dshDisabled, true);
      assert.deepEqual(result.results.map(row => row.uri), ['viking://kb/s1']);
      assert.equal(dshCalls, 0);
      assert.deepEqual(detector.calls, []);
    });
  });

  it('有组：KB context = workspaceScope{sourceIds:[g],includeGlobal:true} + federation:false；seeds 交给 DSH', async () => {
    await withDir('answer-ws-mapped-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, [{ path: workspace, group: 'g' }]);
      const response: SearchResponse = {
        query: 'q',
        results: [hit('viking://kb/s1', 0.9), hit('viking://kb/s2', 0.8)],
        latencyMs: 1,
        degraded: false,
      };
      const gw = fakeGateway(response);
      const sections: SectionStore = {
        getSections: (uri) => (uri === 'viking://kb/s1'
          ? [{ uri, heading: 'H', level: 2, text: 'FULL SECTION' }]
          : null),
      };
      const det = fakeDetector({ available: true, cliVersion: '1.6.7' });
      const dshCalls: WorkspaceDshInput[] = [];
      const dsh: WorkspaceDshRunner = {
        async answerWorkspace(input) {
          dshCalls.push(input);
          return '  Final Answer  ';
        },
      };
      const codeGraphBackend = { search: async () => ({ ok: true as const, text: '' }), read: async () => ({ ok: true as const, text: '' }) };
      const grepBackend = { grep: async () => ({ ok: true as const, text: '' }) };
      let clock = 100;
      const service = new WorkspaceAnswerService({
        gateway: gw.gateway,
        sections,
        workspaces: store,
        sources: () => [sourceConfig('g'), sourceConfig('global', 'global')],
        codeGraph: det.detector,
        codeGraphBackend,
        grepBackend,
        dsh,
        maxAnswerChars: 900,
        topKDefault: 15,
        now: () => {
          clock += 5;
          return clock;
        },
        log: () => undefined,
      });
      const result = await service.answerWorkspace({ query: 'q', workspace });
      assert.equal(result.answered, true);
      assert.equal(result.text, 'Final Answer');
      assert.deepEqual(result.results, []);
      assert.equal(result.degraded, false);
      assert.equal(typeof result.latencyMs, 'number');
      assert.ok(result.latencyMs >= 0);
      assert.equal(gw.calls.length, 1);
      assert.equal(gw.calls[0]?.topK, 15);
      assert.deepEqual(gw.calls[0]?.context, {
        workspaceScope: { sourceIds: ['g'], includeGlobal: true },
        federation: false,
      });
      assert.equal(dshCalls.length, 1);
      assert.equal(dshCalls[0]?.kbEnabled, true);
      assert.deepEqual(dshCalls[0]?.kbContext, gw.calls[0]?.context);
      assert.equal(dshCalls[0]?.seeds.length, 2);
      assert.equal(dshCalls[0]?.seeds[0]?.text, 'FULL SECTION');
      assert.equal(dshCalls[0]?.seeds[1]?.text, 'SNIP', '无章节正文时用 snippet');
      assert.equal(dshCalls[0]?.codeGraphAvailable, true);
      assert.equal(dshCalls[0]?.codeGraphBackend, codeGraphBackend);
      assert.equal(dshCalls[0]?.grepBackend, grepBackend);
      assert.equal(dshCalls[0]?.maxAnswerChars, 900);
      assert.equal(det.calls.length, 1);
      // input.topK 透传
      clock = 100;
      await service.answerWorkspace({ query: 'q2', workspace, topK: 5 });
      assert.equal(gw.calls[1]?.topK, 5);
    });
  });

  it('工作区问答只检查 CodeGraph 状态，不主动调用 ensureFresh 同步', async () => {
    await withDir('answer-ws-cg-status-', async (dir) => {
      const store = makeStoreWith(dir, [{ path: dir, group: 'g' }]);
      const gateway = fakeGateway({ query: 'q', results: [], latencyMs: 1, degraded: false });
      const detector = fakeDetector({ available: true, indexState: 'stale' });
      (detector.detector as unknown as { ensureFresh: () => Promise<never> }).ensureFresh =
        () => { throw new Error('unexpected CodeGraph sync'); };
      const service = new WorkspaceAnswerService({
        gateway: gateway.gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: detector.detector,
        dsh: { async answerWorkspace() { return 'answer'; } },
      });
      const result = await service.answerWorkspace({ query: 'q', workspace: dir });
      assert.equal(result.answered, true);
      assert.equal(result.text, 'answer');
      assert.deepEqual(detector.calls, [dir]);
    });
  });

  it('KB 空/低分/degraded/partial 都不提前弃权', async () => {
    await withDir('answer-ws-kb-empty-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, [{ path: workspace, group: 'g' }]);
      const responses: SearchResponse[] = [
        { query: 'q', results: [], latencyMs: 1, degraded: false },
        { query: 'q', results: [hit('viking://kb/low', 0.01)], latencyMs: 1, degraded: false },
        { query: 'q', results: [], latencyMs: 1, degraded: true, error: 'gateway down' },
        { query: 'q', results: [hit('viking://kb/p')], latencyMs: 1, degraded: false, partial: true, error: 'source b down', sources: ['g', 'global'] },
      ];
      for (const response of responses) {
        const gw = fakeGateway(response);
        let called = 0;
        const service = new WorkspaceAnswerService({
          gateway: gw.gateway,
          sections: undefined,
          workspaces: store,
          sources: () => [sourceConfig('g')],
          codeGraph: fakeDetector().detector,
          dsh: { async answerWorkspace(input) { called += 1; assert.equal(input.kbEnabled, true); return 'answered from code'; } },
          log: () => undefined,
        });
        const result = await service.answerWorkspace({ query: 'q', workspace });
        assert.equal(gw.calls.length, 1, '有组时必须有 KB 检索');
        assert.equal(called, 1, 'KB 为空/低分/degraded/partial 仍进入 DSH');
        assert.equal(result.answered, true);
        assert.equal(result.text, 'answered from code');
      }
    });
  });

  it('无组：0 次 KB 检索、kbEnabled=false、不注册/不传 KB；DSH 失败 → 空命中', async () => {
    await withDir('answer-ws-unmapped-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, []);
      const gw = fakeGateway({ query: 'q', results: [], latencyMs: 1, degraded: false });
      const inputs: WorkspaceDshInput[] = [];
      const service = new WorkspaceAnswerService({
        gateway: gw.gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: fakeDetector().detector,
        dsh: { async answerWorkspace(input) { inputs.push(input); return 'code-only'; } },
        log: () => undefined,
      });
      const ok = await service.answerWorkspace({ query: 'q', workspace });
      assert.equal(ok.answered, true);
      assert.equal(gw.calls.length, 0, '未命中组映射不得查 KB');
      assert.equal(inputs[0]?.kbEnabled, false);
      assert.equal(inputs[0]?.kbContext, undefined);
      assert.deepEqual(inputs[0]?.seeds, []);

      const failing = new WorkspaceAnswerService({
        gateway: gw.gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: fakeDetector().detector,
        dsh: { async answerWorkspace() { throw new Error('dsh down'); } },
        log: () => undefined,
      });
      const fallback = await failing.answerWorkspace({ query: 'q', workspace });
      assert.equal(fallback.answered, false);
      assert.equal(fallback.text, '');
      assert.deepEqual(fallback.results, []);
      assert.equal(fallback.degraded, false);
      assert.equal(fallback.error, undefined);
      assert.equal(fallback.partial, undefined);
      assert.equal(fallback.sources, undefined);
    });
  });

  it('组对应 source 已删除 → 未映射（0 KB 检索 + kbEnabled=false）；disabled 仍视为映射', async () => {
    await withDir('answer-ws-source-gone-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, [{ path: workspace, group: 'gone' }]);
      const gw = fakeGateway({ query: 'q', results: [], latencyMs: 1, degraded: false });
      const inputs: WorkspaceDshInput[] = [];
      const service = new WorkspaceAnswerService({
        gateway: gw.gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: fakeDetector().detector,
        dsh: {
          async answerWorkspace(input) {
            inputs.push(input);
            throw new Error('dsh fail');
          },
        },
        log: () => undefined,
      });
      const result = await service.answerWorkspace({ query: 'q', workspace });
      assert.equal(gw.calls.length, 0);
      assert.equal(inputs[0]?.kbEnabled, false);
      assert.equal(result.answered, false);
      assert.deepEqual(result.results, []);

      // disabled source 仍存在于 resolveSources 列表 → 仍映射，由 gateway 过滤只剩 global。
      const store2 = makeStoreWith(dir, [{ path: workspace, group: 'g' }]);
      const callList: SearchContext[] = [];
      const gw2: GatewayRunner = {
        async search(query, topK, context) {
          callList.push(context ?? {});
          return { query, results: [], latencyMs: 1, degraded: false };
        },
      };
      const service2 = new WorkspaceAnswerService({
        gateway: gw2,
        sections: undefined,
        workspaces: store2,
        sources: () => [sourceConfig('g'), sourceConfig('global', 'global')],
        codeGraph: fakeDetector().detector,
        dsh: { async answerWorkspace() { return 'ok'; } },
        log: () => undefined,
      });
      const mapped = await service2.answerWorkspace({ query: 'q', workspace });
      assert.equal(mapped.answered, true);
      assert.equal(callList.length, 1);
      assert.deepEqual(callList[0]?.workspaceScope, { sourceIds: ['g'], includeGlobal: true });
    });
  });

  it('DSH 不可用（缺省）→ 不触发 CodeGraph 检测；返回 KB 命中回退，无 DSH 错误', async () => {
    await withDir('answer-ws-no-dsh-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, [{ path: workspace, group: 'g' }]);
      const gw = fakeGateway({
        query: 'q',
        results: [hit('viking://kb/s1')],
        latencyMs: 1,
        degraded: false,
        partial: true,
        error: 'partial failure',
        sources: ['g', 'global'],
      });
      const det = fakeDetector({ available: true });
      const service = new WorkspaceAnswerService({
        gateway: gw.gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: det.detector,
        log: () => undefined,
      });
      const result = await service.answerWorkspace({ query: 'q', workspace });
      assert.equal(result.answered, false);
      assert.equal(result.text, '');
      assert.equal(result.degraded, false);
      assert.equal(result.results.length, 1);
      assert.equal(result.error, 'partial failure');
      assert.equal(result.partial, true);
      assert.deepEqual(result.sources, ['g', 'global']);
      assert.equal(det.calls.length, 0, '无 DSH 时不得触发 CodeGraph 检测/同步');
    });
  });

  it('DSH 抛错/空答案 → 回退 KB（error 只来自 KB）；gateway 抛错 → degraded 且仍进入 DSH', async () => {
    await withDir('answer-ws-fallback-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, [{ path: workspace, group: 'g' }]);
      const okGw = fakeGateway({
        query: 'q',
        results: [hit('viking://kb/s1')],
        latencyMs: 1,
        degraded: false,
      });
      for (const dsh of [
        { async answerWorkspace() { throw new Error('dsh boom'); } },
        { async answerWorkspace() { return '   '; } },
      ] as WorkspaceDshRunner[]) {
        const service = new WorkspaceAnswerService({
          gateway: okGw.gateway,
          sections: undefined,
          workspaces: store,
          sources: () => [sourceConfig('g')],
          codeGraph: fakeDetector().detector,
          dsh,
          log: () => undefined,
        });
        const result = await service.answerWorkspace({ query: 'q', workspace });
        assert.equal(result.answered, false);
        assert.equal(result.results.length, 1);
        assert.equal(result.degraded, false);
        assert.equal(result.error, undefined, 'DSH 失败原因绝不进回退 error');
      }

      // gateway 抛错（>300 字符）→ degraded true + error 截断；DSH 仍被调用。
      const boomGw: GatewayRunner = {
        async search() {
          throw new Error('k'.repeat(500));
        },
      };
      let dshCalled = 0;
      const service = new WorkspaceAnswerService({
        gateway: boomGw,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: fakeDetector().detector,
        dsh: { async answerWorkspace() { dshCalled += 1; return 'still answered'; } },
        log: () => undefined,
      });
      const result = await service.answerWorkspace({ query: 'q', workspace });
      assert.equal(dshCalled, 1, 'KB 故障仍进入 DSH');
      assert.equal(result.answered, true);
      assert.equal(result.text, 'still answered');

      const serviceFallback = new WorkspaceAnswerService({
        gateway: boomGw,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: fakeDetector().detector,
        dsh: { async answerWorkspace() { throw new Error('dsh boom'); } },
        log: () => undefined,
      });
      const failed = await serviceFallback.answerWorkspace({ query: 'q', workspace });
      assert.equal(failed.degraded, true);
      assert.equal(failed.error?.length, 300);
      assert.deepEqual(failed.results, []);
    });
  });

  it('CodeGraph 检测抛错 → codeGraphAvailable=false 传给 DSH，仍正常回答', async () => {
    await withDir('answer-ws-detect-throw-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, [{ path: workspace, group: 'g' }]);
      const gw = fakeGateway({ query: 'q', results: [], latencyMs: 1, degraded: false });
      let seen: WorkspaceDshInput | undefined;
      const service = new WorkspaceAnswerService({
        gateway: gw.gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: fakeDetector({ available: false, lastError: '__throw__' }).detector,
        dsh: { async answerWorkspace(input) { seen = input; return 'ok'; } },
        log: () => undefined,
      });
      const result = await service.answerWorkspace({ query: 'q', workspace });
      assert.equal(result.answered, true);
      assert.equal(seen?.codeGraphAvailable, false);
    });
  });

  it('非法 workspace → 抛 WorkspaceInputError（空/相对/不存在/非目录），不触达 gateway/dsh', async () => {
    await withDir('answer-ws-invalid-', async (dir) => {
      const store = makeStoreWith(dir, []);
      const gw = fakeGateway({ query: 'q', results: [], latencyMs: 1, degraded: false });
      const service = new WorkspaceAnswerService({
        gateway: gw.gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: fakeDetector().detector,
        dsh: { async answerWorkspace() { throw new Error('should not run'); } },
        log: () => undefined,
      });
      const file = path.join(dir, 'file.txt');
      writeFileSync(file, 'x', 'utf8');
      for (const bad of ['', 'relative/path', path.join(dir, 'missing'), file]) {
        await assert.rejects(
          () => service.answerWorkspace({ query: 'q', workspace: bad }),
          (error: unknown) => error instanceof WorkspaceInputError && error.name === 'WorkspaceInputError',
        );
      }
      assert.equal(gw.calls.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// DshAnswerer.answerWorkspace（fake runtime，不 boot DSH）
// ---------------------------------------------------------------------------

interface DshHarness {
  runtime: import('../src/dsh/boot.js').DshRuntime;
  defs: Map<string, any>;
  state: {
    followupText: string;
    deny: string[];
    agentOptions: Record<string, unknown> | undefined;
    emitted: boolean;
  };
}

function makeDshHarness(options: {
  text?: string;
  empty?: boolean;
  neverIdle?: boolean;
} = {}): DshHarness {
  const defs = new Map<string, any>();
  const state = {
    followupText: '',
    deny: [] as string[],
    agentOptions: undefined as Record<string, unknown> | undefined,
    emitted: false,
  };
  let listener: ((session: { id: string }, event: unknown) => void) | undefined;
  const agentCtx = {
    tools: {
      register(def: any) {
        defs.set(def.name, def);
      },
      schemas() {
        return [...defs.keys(), 'global_tool'].map((name) => ({ name }));
      },
      restrict(opts: { deny?: string[] }) {
        state.deny.push(...(opts?.deny ?? []));
      },
    },
  };
  const runtime = {
    ctx: {
      get: (name: string) => {
        if (name !== 'agents') return undefined;
        return {
          async create(createOptions: any) {
            state.agentOptions = createOptions.agentOptions;
            if (typeof createOptions.setup === 'function') await createOptions.setup(agentCtx);
            return {
              agent: {
                followup(message: any) {
                  state.followupText = message?.content?.[0]?.text ?? '';
                  if (options.empty !== true) {
                    state.emitted = true;
                    listener?.({ id: createOptions.sessionId }, {
                      type: 'assistant/message',
                      data: { message: { content: [{ type: 'text', text: options.text ?? 'FINAL ANSWER' }] } },
                    });
                  }
                },
                whenIdle() {
                  return options.neverIdle === true ? new Promise<void>(() => undefined) : Promise.resolve();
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
        listener = handler;
        return () => {
          listener = undefined;
        };
      },
    },
    async dispose() {
      return undefined;
    },
  };
  return { runtime, defs, state };
}

function makeDshAnswerer(options: {
  harness: DshHarness;
  gateway?: GatewayRunner;
  sections?: SectionStore;
  workspaceTimeoutMs?: number;
  maxAnswerChars?: number;
}): DshAnswerer {
  const answerer = new DshAnswerer({
    boot: async () => options.harness.runtime,
    provider: 'litllm',
    model: 'deepseek-flash',
    useTools: true,
    log: () => undefined,
    ...(options.gateway === undefined ? {} : { gateway: options.gateway }),
    ...(options.sections === undefined ? {} : { sections: options.sections }),
    ...(options.workspaceTimeoutMs === undefined ? {} : { workspaceTimeoutMs: options.workspaceTimeoutMs }),
    ...(options.maxAnswerChars === undefined ? {} : { maxAnswerChars: options.maxAnswerChars }),
  });
  return answerer;
}

function fakeDshInput(overrides: Partial<WorkspaceDshInput> = {}): WorkspaceDshInput {
  return {
    query: '问题',
    workspace: '/ws/proj',
    kbEnabled: true,
    seeds: [{ uri: 'viking://kb/s1', heading: 'H', text: 'KBSEED' }],
    kbContext: { workspaceScope: { sourceIds: ['g'], includeGlobal: true }, federation: false },
    detector: { invalidate: () => undefined } as unknown as import('../src/workspace/detect.js').CodeGraphDetector,
    codeGraphAvailable: true,
    codeGraphBackend: {
      search: async () => ({ ok: true as const, text: '[]' }),
      read: async () => ({ ok: true as const, text: 'code' }),
    },
    grepBackend: { grep: async () => ({ ok: true as const, text: '{"matches":[],"truncated":false}' }) },
    maxAnswerChars: 900,
    ...overrides,
  };
}

describe('T6 DshAnswerer.answerWorkspace（fake runtime）', () => {
  const noGateway: GatewayRunner = {
    async search(query): Promise<SearchResponse> {
      return { query, results: [], latencyMs: 1, degraded: false };
    },
  };
  const sections: SectionStore = {
    getSections: (uri) => (uri === 'viking://kb/s1' ? [{ uri, heading: 'H', level: 2, text: 'FULL' }] : null),
  };

  it('prompt 含 §7.4 六条要求 + 预算/截断/seed 文案；纯文本原样返回（不 JSON 解析）', async () => {
    const harness = makeDshHarness({ text: '  # 标题\n**粗体**答案，引用 src/a.ts:1-2  ' });
    const answerer = makeDshAnswerer({ harness, gateway: noGateway, sections });
    const text = await answerer.answerWorkspace(fakeDshInput({ maxAnswerChars: 900 }));
    assert.equal(text, '# 标题\n**粗体**答案，引用 src/a.ts:1-2');
    const prompt = harness.state.followupText;
    for (const needle of [
      'knowledge_search',
      'knowledge_expand',
      'codegraph_search',
      'codegraph_read',
      'code_grep',
      '快速校验模式',
      '最少验证',
      '立即收口',
      '不要穷举',
      '只输出答案正文',
      'workspace 相对路径',
      '不输出工具调用过程',
      'DSH',
      '读不到代码',
      'maxAnswerChars',
      'KBSEED',
      'viking://kb/s1',
    ]) {
      if (needle === 'maxAnswerChars') {
        assert.match(prompt, /不超过 900 字符/);
      } else {
        assert.ok(prompt.includes(needle) || needle === 'DSH' ? true : prompt.includes(needle), `prompt 缺少：${needle}`);
      }
    }
    assert.ok(prompt.includes('DSH 相关说明'), '应明确不输出 DSH 相关说明');
    assert.match(prompt, /最多 12 次调用/);
    assert.doesNotMatch(prompt, /工具调用次数不设上限/);
    assert.ok(buildWorkspacePrompt({ query: 'q', seeds: [], kbEnabled: false, codegraphAvailable: false }).includes('没有 KB 可用'));
  });

  it('trim + 按 maxAnswerChars 截断', async () => {
    const harness = makeDshHarness({ text: '  welcome to the machine  ' });
    const answerer = makeDshAnswerer({ harness, gateway: noGateway, sections, maxAnswerChars: 10 });
    const text = await answerer.answerWorkspace(fakeDshInput({ maxAnswerChars: 10 }));
    assert.equal(text, 'welcome to');
    assert.equal(text.length, 10);
  });

  it('workspace 默认不截断答案，也不在 prompt 中设置答案字数上限', async () => {
    const answer = 'x'.repeat(1200);
    const harness = makeDshHarness({ text: answer });
    const answerer = makeDshAnswerer({ harness, gateway: noGateway, sections });
    const text = await answerer.answerWorkspace(fakeDshInput({ maxAnswerChars: undefined }));
    assert.equal(text, answer);
    assert.equal(harness.state.followupText.includes('答案正文不超过'), false);
    assert.equal(WORKSPACE_ANSWER_TIMEOUT_MS, 5 * 60_000);
  });

  it('空文本 → 抛错（含 assistant 文本），供上层回退', async () => {
    const harness = makeDshHarness({ empty: true });
    const answerer = makeDshAnswerer({ harness, gateway: noGateway, sections });
    await assert.rejects(() => answerer.answerWorkspace(fakeDshInput()), /assistant 文本/);
  });

  it('工具注册集合按 kbEnabled × codeGraphAvailable 条件变化；keep-set 不误 deny scoped；无 workspace 参数', async () => {
    const cases = [
      { kbEnabled: true, codeGraphAvailable: true, expected: ['code_grep', 'codegraph_read', 'codegraph_search', 'knowledge_expand', 'knowledge_search'] },
      { kbEnabled: true, codeGraphAvailable: false, expected: ['code_grep', 'knowledge_expand', 'knowledge_search'] },
      { kbEnabled: false, codeGraphAvailable: true, expected: ['code_grep', 'codegraph_read', 'codegraph_search'] },
      { kbEnabled: false, codeGraphAvailable: false, expected: ['code_grep'] },
    ];
    for (const item of cases) {
      const harness = makeDshHarness({ text: 'ok' });
      const answerer = makeDshAnswerer({ harness, gateway: noGateway, sections });
      await answerer.answerWorkspace(fakeDshInput({
        kbEnabled: item.kbEnabled,
        codeGraphAvailable: item.codeGraphAvailable,
        ...(item.kbEnabled ? { kbContext: { workspaceScope: { sourceIds: ['g'], includeGlobal: true }, federation: false } } : { kbContext: undefined }),
      }));
      assert.deepEqual([...harness.defs.keys()].sort(), item.expected, JSON.stringify(item));
      for (const def of harness.defs.values()) {
        assert.equal('workspace' in (def.parameters ?? {}), false, `${def.name} 参数不得含 workspace`);
      }
      assert.ok(harness.state.deny.includes('global_tool'), '其它全局工具必须被 restrict deny');
      for (const name of item.expected) {
        assert.equal(harness.state.deny.includes(name), false, `scoped 工具 ${name} 不得被 deny`);
      }
    }
  });

  it('Workspace KB 工具超时指示模型输出正文', async () => {
    const harness = makeDshHarness({ text: 'ok' });
    const answerer = new DshAnswerer({
      boot: async () => harness.runtime,
      gateway: { search: () => new Promise(() => {}) },
      workspaceToolTimeoutMs: 10,
    });
    await answerer.answerWorkspace(fakeDshInput());
    const pending = harness.defs.get('knowledge_search')!.execute({ query: 'slow' });
    await new Promise(resolve => setTimeout(resolve, 30));
    const response = JSON.parse(await pending);
    assert.equal(response.error, 'TOOL_TIMEOUT');
    assert.match(response.instruction, /答案正文/);
    assert.doesNotMatch(response.instruction, /JSON/);
    await answerer.dispose();
  });

  it('knowledge_search 闭包使用本次请求 kbContext；工作区工具调用有快速校验上限', async () => {
    const contexts: Array<SearchContext | undefined> = [];
    const gw: GatewayRunner = {
      async search(query, _topK, context): Promise<SearchResponse> {
        contexts.push(context);
        return { query, results: [hit('viking://kb/s1')], latencyMs: 1, degraded: false };
      },
    };
    const harness = makeDshHarness({ text: 'ok' });
    const answerer = makeDshAnswerer({ harness, gateway: gw, sections });
    const kbContext: SearchContext = { workspaceScope: { sourceIds: ['g'], includeGlobal: true }, federation: false };
    await answerer.answerWorkspace(fakeDshInput({ kbContext, codeGraphAvailable: true }));
    const searchTool = harness.defs.get('knowledge_search');
    assert.ok(searchTool);
    const payload = await searchTool.execute({ query: 'hello', topK: 2 });
    assert.equal(JSON.parse(payload as string).results[0].uri, 'viking://kb/s1');
    assert.deepEqual(contexts[0], kbContext);

    const budgetHarness = makeDshHarness({ text: 'ok' });
    const budgetAnswerer = makeDshAnswerer({ harness: budgetHarness, gateway: gw, sections });
    await budgetAnswerer.answerWorkspace(fakeDshInput({ kbContext, codeGraphAvailable: true }));
    const grepTool = budgetHarness.defs.get('code_grep');
    assert.ok(grepTool);
    for (let index = 0; index < 3; index += 1) {
      const result = await grepTool.execute({ pattern: 'x' });
      assert.equal(JSON.parse(result as string).matches.length, 0);
    }
    const fourth = JSON.parse(await grepTool.execute({ pattern: 'x' }) as string) as { error?: string };
    assert.equal(fourth.error, 'BUDGET_EXCEEDED');
  });

  it('整体超时（workspaceTimeoutMs 注入小值）→ reject', async () => {
    const harness = makeDshHarness({ neverIdle: true });
    const answerer = makeDshAnswerer({ harness, gateway: noGateway, sections, workspaceTimeoutMs: 20 });
    const started = Date.now();
    await assert.rejects(() => answerer.answerWorkspace(fakeDshInput()), /timeout/i);
    assert.ok(Date.now() - started < 1000);
  });

  it('CR-2：ensureRuntime boot 挂起也受 workspaceTimeoutMs 约束（20ms 内 reject，不挂住）', async () => {
    const harness = makeDshHarness({ text: 'ok' });
    let count = 0;
    const answerer = new DshAnswerer({
      gateway: noGateway, sections, workspaceTimeoutMs: 20,
      boot: () => ++count === 1 ? new Promise(() => {}) : Promise.resolve(harness.runtime),
    });
    const started = Date.now();
    await assert.rejects(() => answerer.answerWorkspace(fakeDshInput()), /timeout/i);
    assert.ok(Date.now() - started < 1000, 'boot 挂起必须在超时窗口内返回');
    assert.equal(await answerer.answerWorkspace(fakeDshInput()), 'ok');
    assert.equal(count, 2, '超时后重新启动，不复用悬挂的 promise');
  });

  it('CR-11：kbEnabled:true 但 kbContext 缺失 → 不注册 knowledge_*，prompt 不声称 KB 可用', async () => {
    const harness = makeDshHarness({ text: 'ok' });
    const answerer = makeDshAnswerer({ harness, gateway: noGateway, sections });
    await answerer.answerWorkspace(fakeDshInput({
      kbEnabled: true,
      kbContext: undefined,
      codeGraphAvailable: true,
    }));
    assert.deepEqual([...harness.defs.keys()].sort(), ['code_grep', 'codegraph_read', 'codegraph_search']);
    const prompt = harness.state.followupText;
    assert.match(prompt, /没有 KB 可用/);
    assert.match(prompt, /不要调用 knowledge_\* 工具/);
  });
});

describe('T6 WorkspaceAnswerService 单一 deadline（CR-2 / D2）', () => {
  it('fake dsh 永不 resolve：注入小 timeoutMs → 限时返回 answered:false KB 回退（无 DSH 文案）', async () => {
    await withDir('answer-ws-deadline-dsh-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, [{ path: workspace, group: 'g' }]);
      const response: SearchResponse = {
        query: 'q',
        results: [hit('viking://kb/s1', 0.9)],
        latencyMs: 1,
        degraded: false,
      };
      const gw = fakeGateway(response);
      const service = new WorkspaceAnswerService({
        gateway: gw.gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: fakeDetector({ available: true }).detector,
        dsh: { async answerWorkspace(): Promise<string> { return await new Promise<string>(() => undefined); } },
        timeoutMs: 30,
        log: () => undefined,
      });
      const started = Date.now();
      const result = await service.answerWorkspace({ query: 'q', workspace });
      assert.ok(Date.now() - started < 1500, '必须在 deadline 内返回');
      assert.equal(result.answered, false);
      assert.equal(result.text, '');
      assert.equal(result.degraded, false);
      assert.equal(result.results.length, 1, '回退携带 KB 命中');
      assert.equal(result.error, undefined, 'DSH 超时文案不得进入公开 error');
      assert.equal(JSON.stringify(result).includes('DSH'), false);
    });
  });

  it('指定来源的 DSH 超时也返回 KB 命中并标记 timedOut', async () => {
    await withDir('answer-ws-deadline-source-', async (dir) => {
      const store = makeStoreWith(dir, [{ path: dir, group: 'g' }]);
      const localGateway: GatewayRunner = {
        requireDsh: true,
        hasWorkspaceSource: () => true,
        async search(query): Promise<SearchResponse> {
          return { query, results: [hit('markdown://workspace/a.md')], latencyMs: 1, degraded: false };
        },
      };
      const service = new WorkspaceAnswerService({
        gateway: localGateway,
        sections: undefined,
        workspaces: store,
        documents: async () => localGateway,
        sources: () => [sourceConfig('g')],
        codeGraph: fakeDetector({ available: true }).detector,
        dsh: { async answerWorkspace(): Promise<string> { return await new Promise<string>(() => undefined); } },
        timeoutMs: 30,
        log: () => undefined,
      });
      const result = await service.answerWorkspace({ query: 'q', workspace: dir, source: 'workspace' });
      assert.equal(result.timedOut, true);
      assert.equal(result.results.length, 1);
      assert.equal(result.answered, false);
    });
  });

  it('fake CodeGraph status 永不 resolve：限时回退 KB（不卡在 CodeGraph status）', async () => {
    await withDir('answer-ws-deadline-cg-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, [{ path: workspace, group: 'g' }]);
      const gw = fakeGateway({
        query: 'q',
        results: [hit('viking://kb/s1', 0.9)],
        latencyMs: 1,
        degraded: false,
      });
      const detector = fakeDetector().detector;
      (detector as unknown as { checkStatus: (ws: string, budget?: number) => Promise<never> }).checkStatus =
        () => new Promise<never>(() => undefined);
      let dshCalls = 0;
      const service = new WorkspaceAnswerService({
        gateway: gw.gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: detector,
        dsh: { async answerWorkspace() { dshCalls += 1; return 'should-not-run'; } },
        timeoutMs: 30,
        log: () => undefined,
      });
      const started = Date.now();
      const result = await service.answerWorkspace({ query: 'q', workspace });
      assert.ok(Date.now() - started < 1500, 'CodeGraph 挂起不得突破总 deadline');
      assert.equal(result.answered, false);
      assert.deepEqual(result.results.map((item) => item.uri), ['viking://kb/s1']);
      assert.equal(dshCalls, 0, 'deadline 已耗尽不得再启动 DSH');
      assert.equal(JSON.stringify(result).includes('DSH'), false);
    });
  });

  it('fake gateway 永不 resolve：限时返回 degraded KB 回退（KB 侧 timeout 文案，不触 DSH）', async () => {
    await withDir('answer-ws-deadline-kb-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, [{ path: workspace, group: 'g' }]);
      const gateway: GatewayRunner = {
        async search(): Promise<SearchResponse> { return await new Promise<SearchResponse>(() => undefined); },
      };
      let dshCalls = 0;
      const service = new WorkspaceAnswerService({
        gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: fakeDetector().detector,
        dsh: { async answerWorkspace() { dshCalls += 1; return 'should-not-run'; } },
        timeoutMs: 30,
        log: () => undefined,
      });
      const started = Date.now();
      const result = await service.answerWorkspace({ query: 'q', workspace });
      assert.ok(Date.now() - started < 1500, 'KB 挂起不得突破总 deadline');
      assert.equal(result.answered, false);
      assert.equal(result.degraded, true);
      assert.deepEqual(result.results, []);
      assert.match(String(result.error), /kb search timeout/i);
      assert.equal(result.error?.includes('DSH') ?? false, false);
      assert.equal(dshCalls, 0);
    });
  });

  it('预算到点但时钟仍显示 remaining>0：不得继续 CodeGraph/DSH（定时器先于 Date.now deadline 的回归）', async () => {
    await withDir('answer-ws-deadline-clock-', async (dir) => {
      const workspace = dir;
      const store = makeStoreWith(dir, [{ path: workspace, group: 'g' }]);
      const gateway: GatewayRunner = {
        async search(): Promise<SearchResponse> { return await new Promise<SearchResponse>(() => undefined); },
      };
      const det = fakeDetector({ available: true });
      let dshCalls = 0;
      const service = new WorkspaceAnswerService({
        gateway,
        sections: undefined,
        workspaces: store,
        sources: () => [sourceConfig('g')],
        codeGraph: det.detector,
        dsh: { async answerWorkspace() { dshCalls += 1; return 'should-not-run'; } },
        // 模拟 Date.now 停在 deadline 前 1ms 的整数毫秒边界：remaining() 永远为 30。
        now: () => 1000,
        timeoutMs: 30,
        log: () => undefined,
      });
      const started = Date.now();
      const result = await service.answerWorkspace({ query: 'q', workspace });
      assert.ok(Date.now() - started < 1500, '超时仍须限时返回');
      assert.equal(result.answered, false);
      assert.equal(result.degraded, true);
      assert.match(String(result.error), /workspace kb search timeout/i);
      assert.equal(dshCalls, 0, '预算到点不得再启动 DSH');
      assert.equal(det.calls.length, 0, '预算到点不得再做 CodeGraph status');
    });
  });
});

// ---------------------------------------------------------------------------
// AnswerService 集成 + HTTP /api/answer 白名单 + 静态接线
// ---------------------------------------------------------------------------

describe('T6 AnswerService workspace 委托 / HTTP /api/answer 白名单 / 静态接线', () => {
  function makeAnswerService(workspaceAnswer?: WorkspaceAnswerRunner): AnswerService {
    const gateway: GatewayRunner = {
      async search(query): Promise<SearchResponse> {
        return { query, results: [], latencyMs: 1, degraded: false };
      },
    };
    const answerer = { async answer(): Promise<AnswerDigest> { return EMPTY_DIGEST; } };
    return new AnswerService({
      gateway,
      sections: { getSections: () => null } as unknown as SectionStore,
      fastAnswerer: answerer,
      deepAnswerer: answerer,
      log: () => undefined,
      ...(workspaceAnswer === undefined ? {} : { workspaceAnswer }),
    });
  }

  it('answerWorkspace 委派 workspaceAnswer；无装配时抛 WorkspaceInputError("workspace 流程未装配")', async () => {
    const calls: unknown[] = [];
    const runner: WorkspaceAnswerRunner = {
      async answerWorkspace(input) {
        calls.push(input);
        return {
          query: input.query,
          text: 'answer',
          answered: true,
          results: [],
          degraded: false,
          latencyMs: 1,
        };
      },
    };
    const service = makeAnswerService(runner);
    const result = await service.answerWorkspace({ query: 'q', workspace: '/ws' });
    assert.equal(result.answered, true);
    assert.deepEqual(calls, [{ query: 'q', workspace: '/ws' }]);

    const none = makeAnswerService();
    await assert.rejects(
      () => none.answerWorkspace({ query: 'q', workspace: '/ws' }),
      (error: unknown) => error instanceof WorkspaceInputError && error.message === 'workspace 流程未装配',
    );
  });

  it('answerWorkspace 登记在途计数：waitIdle 等到 workspace 请求结束', async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const runner: WorkspaceAnswerRunner = {
      async answerWorkspace(input) {
        await pending;
        return { query: input.query, text: 'done', answered: true, results: [], degraded: false, latencyMs: 1 };
      },
    };
    const service = makeAnswerService(runner);
    const call = service.answerWorkspace({ query: 'q', workspace: '/ws' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const waiting = service.waitIdle(1000);
    release?.();
    const [value, idle] = await Promise.all([call, waiting]);
    assert.equal(value.text, 'done');
    assert.equal(idle.drained, true);
    assert.equal(idle.inFlight, 0);
  });

  it('HTTP /api/answer 白名单：不输出 partial/sources（契约不变）', async () => {
    const answer: AnswerRunner = {
      async answer(query, _topK, mode): Promise<import('../src/types.js').AnswerResult> {
        return {
          query,
          answer: EMPTY_DIGEST,
          results: [hit('viking://kb/s1')],
          latencyMs: 3,
          degraded: false,
          mode: mode ?? 'fast',
          partial: true,
          sources: ['g', 'global'],
        };
      },
    };
    const server = createHttpServer({ gateway: { async search(query) { return { query, results: [], latencyMs: 1, degraded: false }; } }, config: defaultConfig(), answer, log: null });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}/api/answer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'q', mode: 'fast' }),
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as Record<string, unknown>;
      assert.deepEqual(Object.keys(body).sort(), ['answer', 'degraded', 'latencyMs', 'mode', 'query', 'results']);
      assert.equal('partial' in body, false);
      assert.equal('sources' in body, false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('静态接线：assemble 传 deps.workspace（第 7 参）；service 构造并复用 workspaceRuntime', () => {
    const assemble = readFileSync(path.join(WORKSPACE_ROOT, 'src', 'service', 'assemble.ts'), 'utf8');
    assert.match(assemble, /deps\.workspace/);
    assert.match(assemble, /new WorkspaceAnswerService\(/);
    assert.doesNotMatch(assemble, /timeoutMs: answer\.timeoutMs/);
    assert.match(assemble, /workspaceAnswer/);
    const service = readFileSync(path.join(WORKSPACE_ROOT, 'src', 'service', 'service.ts'), 'utf8');
    assert.match(service, /createWorkspaceRuntime\(/);
    assert.match(service, /workspace: workspaceRuntime/);
    assert.match(service, /workspaces: workspaceSettings/);
    assert.doesNotMatch(service, /unboundedTools:\s*true/);
  });
});
