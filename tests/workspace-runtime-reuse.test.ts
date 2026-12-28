/**
 * R5（CR-4）· workspace 运行期跨热应用复用（行为级）：
 * 真实 startService + 注入 spy detector，触发热应用（sources.save）后：
 * - ServiceHandle.workspaceRuntime 与 detector 仍是同一实例；
 * - CodeGraph 正向缓存保留（getCached 仍 available，不丢）；
 * - HTTP /mcp 的 synaptex_answer(workspace) 路径仍使用同一 runtime/detector/store。
 * 全部离线；临时目录只用 makeTempDir。
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { defaultConfig } from '../src/config.js';
import { startService, type ServiceHandle } from '../src/service/index.js';
import type {
  AppConfig,
  GatewayRunner,
  KbSourceConfig,
  SearchContext,
  SearchResponse,
} from '../src/types.js';
import { createCodeGraphDetector, type CodeGraphDetector } from '../src/workspace/detect.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { registerProjectMcp } from './helpers/project-mcp.js';

const STATUS_JSON = JSON.stringify({
  initialized: true,
  version: '1.6.7',
  pendingChanges: { added: 0, modified: 0, removed: 0 },
  index: { reindexRecommended: false, state: 'complete' },
});

function source(id: string, scope: 'project' | 'global', kbUri: string): KbSourceConfig {
  return {
    id,
    baseUrl: `http://127.0.0.1:${scope === 'project' ? 1933 : 1934}`,
    kbUri,
    project: scope === 'project' ? 'p1' : 'p2',
    scope,
    enabled: true,
  };
}

function makeConfig(sources: KbSourceConfig[]): AppConfig {
  return { ...defaultConfig(), sources, defaultProject: 'p1' };
}

describe('R5 workspace runtime 跨热应用复用（行为级）', () => {
  it('sources.save 热应用后同一 detector/缓存保留，/mcp workspace 路径仍走同一 runtime/store', async () => {
    const dataDir = makeTempDir('ws-runtime-reuse-');
    const workspace = makeTempDir('ws-runtime-reuse-ws-');
    let service: ServiceHandle | undefined;
    try {
      const initialSources = [
        source('g1', 'project', 'viking://kb/g1'),
        source('g2', 'global', 'viking://kb/g2-old'),
      ];
      const config = makeConfig(initialSources);
      // 映射写入 <dataDir>/workspaces.json，组指向 g1。
      writeFileSync(
        path.join(dataDir, 'workspaces.json'),
        `${JSON.stringify({ version: 1, workspaces: [{ path: workspace, group: 'g1' }] }, null, 2)}\n`,
        'utf8',
      );

      let statusRuns = 0;
      const baseDetector = createCodeGraphDetector({
        locate: () => ({ command: 'codegraph', args: [] }),
        run: async () => {
          statusRuns += 1;
          return { stdout: STATUS_JSON, stderr: '', exitCode: 0, timedOut: false };
        },
      });
      const ensureFreshCalls: Array<{ workspace: string; budget?: number }> = [];
      const spyDetector: CodeGraphDetector = {
        locate: () => baseDetector.locate(),
        getCached: (value) => baseDetector.getCached(value),
        detect: (value) => baseDetector.detect(value),
        checkStatus: (value, budget) => baseDetector.checkStatus(value, budget),
        ensureFresh: (value, budget) => {
          ensureFreshCalls.push({ workspace: value, ...(budget === undefined ? {} : { budget }) });
          return baseDetector.ensureFresh(value, budget);
        },
        invalidate: (value, reason) => baseDetector.invalidate(value, reason),
      };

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
              snippet: 'SNIP',
            }],
            latencyMs: 1,
            degraded: false,
          };
        },
      };

      service = await startService({
        config,
        dataDir,
        port: 0,
        lockFile: null,
        workspaceRuntime: { detector: spyDetector },
        createGateway: () => gateway,
        createAnswer: () => undefined,
        createMemoryTools: () => [],
        log: null,
        info: () => undefined,
        error: () => undefined,
      });

      // 启动即装配该 runtime；预热 CodeGraph 正向缓存。
      assert.equal(service.workspaceRuntime.detector, spyDetector);
      const handle = service;
      const warmed = await handle.workspaceRuntime.detector.ensureFresh(workspace);
      assert.equal(warmed.available, true);
      assert.equal(handle.workspaceRuntime.detector.getCached(workspace)?.available, true);
      assert.equal(statusRuns, 1);
      const runtimeBefore = handle.workspaceRuntime;
      const storeBefore = handle.workspaceRuntime.store;

      // 触发热应用：g2 的 kbUri 变化 → 必须重建 gateway/answer，但 runtime 复用。
      const saved = await handle.sources.save({
        mode: 'multi',
        sources: [
          source('g1', 'project', 'viking://kb/g1'),
          source('g2', 'global', 'viking://kb/g2-new'),
        ],
        defaultProject: 'p1',
      });
      assert.equal(saved.applied, true);
      assert.equal(saved.noop, false, '必须真的触发热应用');

      assert.equal(handle.workspaceRuntime, runtimeBefore, 'runtime 引用必须跨热应用复用');
      assert.equal(handle.workspaceRuntime.detector, spyDetector, 'detector 必须是同一实例');
      assert.equal(handle.workspaceRuntime.store, storeBefore, 'store 必须是同一实例');
      assert.equal(
        handle.workspaceRuntime.detector.getCached(workspace)?.available,
        true,
        '热应用后 CodeGraph 正向缓存必须保留',
      );
      assert.equal(statusRuns, 1, '热应用不得重新 locate/status（缓存保留）');

      // HTTP /mcp 的 workspace 分支：走热应用后新装配的 WorkspaceAnswerService + 同一 runtime/store。
      const client = new Client({ name: 'ws-runtime-reuse-test', version: '0.0.0' });
      const transport = new StreamableHTTPClientTransport(await registerProjectMcp(handle.url, workspace));
      await client.connect(transport);
      try {
        const result = await client.callTool({
          name: 'synaptex_answer',
          arguments: { query: '热应用后问题', workspace },
        });
        assert.notEqual(result.isError, true);
        const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
        const body = JSON.parse(content?.[0]?.text ?? '{}') as {
          query?: string;
          degraded?: boolean;
          results?: Array<{ uri: string }>;
        };
        assert.equal(body.query, '热应用后问题');
        assert.equal(body.degraded, false);
        assert.equal(body.results?.[0]?.uri, 'viking://kb/g1/s1', '同一 store 的映射仍生效（组 g1）');
      } finally {
        await client.close();
      }
      // 说明：无 answer backend 时 WorkspaceAnswerService 仅回退 KB（不触发 CodeGraph 检测），
      // 故 ensureFresh 只来自预热；detector/store 复用由上面的实例同一性与缓存断言锁定。
      assert.equal(ensureFreshCalls.length, 1);
      assert.equal(statusRuns, 1);
      assert.equal(handle.workspaceRuntime.detector, spyDetector);
      // gateway 面向新配置装配（g1 仍在），项目端点只查组 g1，排除 global。
      assert.deepEqual(gatewayCalls[0]?.context, {
        workspaceScope: { sourceIds: ['g1'], includeGlobal: false },
        federation: false,
      });
    } finally {
      if (service !== undefined) await service.close();
      cleanupTempDir(workspace);
      cleanupTempDir(dataDir);
    }
  });
});
