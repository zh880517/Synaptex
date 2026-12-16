/**
 * T3 · 内部检索上下文 `workspaceScope`（组 source + 启用 global）网关行为（plan.md §3.3）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Gateway } from '../src/gateway.js';
import type {
  GatewayConfig,
  KbClient,
  KbDoc,
  KbSource,
  SearchContext,
  SourceScope,
} from '../src/types.js';

const QUERY = '特效 GM 指令怎么下发？';
const HEADING = '特效 GM 指令';
const BODY = '特效 GM 指令支持 play_effect 与 stop_effect 两类操作，用于战斗内临时替换技能特效。';

const CONFIG: GatewayConfig = {
  topK: 5,
  candidateLimit: 20,
  maxPerDoc: 2,
  docWeight: 0.45,
  lexWeight: 0.55,
  headingBonus: 0.15,
  bodyBonus: 0.03,
  existenceCoverage: 0.8,
  minLexical: 0,
  globalWeight: 0.9,
  globalQuota: 2,
  sourceTimeoutMs: 5_000,
};

function doc(uri: string, score: number): KbDoc {
  return { uri, score, content: `# ${uri}\n\n## ${HEADING}\n\n${BODY}\n` };
}

function fakeClient(docs: readonly KbDoc[]): KbClient & { calls: number } {
  const client = {
    calls: 0,
    async find() {
      client.calls += 1;
      return docs.map((item) => ({ ...item }));
    },
  };
  return client;
}

function source(id: string, project: string, scope: SourceScope, client: KbClient, enabled = true): KbSource {
  return { id, project, scope, client, enabled };
}

function fixture(overrides: { groupDisabled?: boolean; globalDisabled?: boolean; globalDocs?: readonly KbDoc[] } = {}) {
  const group = fakeClient([doc('viking://kb/group.md', 0.8)]);
  const other = fakeClient([doc('viking://kb/other.md', 0.95)]);
  const global = fakeClient(overrides.globalDocs ?? [doc('viking://kb/global.md', 0.85)]);
  const sources = [
    source('g', 'mltrunk', 'project', group, !overrides.groupDisabled),
    source('other', 'other', 'project', other),
    source('global', 'mltrunk', 'global', global, !overrides.globalDisabled),
  ];
  const gateway = new Gateway({ sources, defaultProject: 'mltrunk', config: CONFIG });
  return { gateway, group, other, global };
}

function scope(sourceIds: string[], includeGlobal = true): SearchContext {
  return { workspaceScope: { sourceIds, includeGlobal } };
}

describe('T3 gateway workspaceScope：组 source + global', () => {
  it('组 source + 启用 global 并行；其它 project source 不调用、不返回', async () => {
    const { gateway, group, other, global } = fixture();
    const response = await gateway.search(QUERY, 5, scope(['g']));
    assert.equal(response.degraded, false);
    assert.deepEqual(response.sources, ['g', 'global']);
    assert.equal(group.calls, 1);
    assert.equal(global.calls, 1);
    assert.equal(other.calls, 0);
    assert.ok(response.results.some((hit) => hit.uri === 'viking://kb/group.md'));
    assert.ok(response.results.some((hit) => hit.uri === 'viking://kb/global.md'));
    assert.equal(response.results.some((hit) => hit.uri === 'viking://kb/other.md'), false);
    for (const hit of response.results) {
      assert.equal(hit.source === 'g' || hit.source === 'global', true);
    }
  });

  it('组 source disabled 时只剩启用 global', async () => {
    const { gateway, group, other, global } = fixture({ groupDisabled: true });
    const response = await gateway.search(QUERY, 5, scope(['g']));
    assert.equal(response.degraded, false);
    assert.equal(group.calls, 0);
    assert.equal(other.calls, 0);
    assert.equal(global.calls, 1);
    assert.ok(response.results.every((hit) => hit.uri === 'viking://kb/global.md'));
    assert.equal(response.sources, undefined, '合格 source 只剩一个时走单 source 旧形状（无 sources）');
  });

  it('组 source 与 global 都 disabled → 空结果、degraded=false、无 error、不泄漏其它组', async () => {
    const { gateway, other } = fixture({ groupDisabled: true, globalDisabled: true });
    const response = await gateway.search(QUERY, 5, scope(['g']));
    assert.equal(response.degraded, false);
    assert.deepEqual(response.results, []);
    assert.equal(response.error, undefined, 'workspaceScope 无合格 source 不得返回旧 no source 错误');
    assert.equal(response.sources, undefined);
    assert.equal(other.calls, 0);
  });

  it('未知 source id 只选 global；includeGlobal=false 时为空且不选任何非 global', async () => {
    const { gateway, group, other, global } = fixture();
    const withGlobal = await gateway.search(QUERY, 5, scope(['unknown'], true));
    assert.equal(withGlobal.degraded, false);
    assert.equal(withGlobal.results.length > 0, true);
    assert.ok(withGlobal.results.every((hit) => hit.uri === 'viking://kb/global.md'));
    assert.equal(withGlobal.sources, undefined, '单 source 旧形状');
    assert.equal(global.calls, 1);
    assert.equal(group.calls, 0);
    assert.equal(other.calls, 0);

    const withoutGlobal = await gateway.search(QUERY, 5, scope(['unknown'], false));
    assert.equal(withoutGlobal.degraded, false);
    assert.deepEqual(withoutGlobal.results, []);
    assert.equal(withoutGlobal.error, undefined);
    assert.deepEqual(withoutGlobal.sources, undefined);
  });

  it('重复 source id 只计一次', async () => {
    const { gateway, group } = fixture();
    const response = await gateway.search(QUERY, 5, scope(['g', 'g', 'g']));
    assert.equal(group.calls, 1);
    assert.deepEqual(response.sources, ['g', 'global']);
  });

  it('workspaceScope 忽略调用方 project/scopes', async () => {
    const { gateway, group, other, global } = fixture();
    const response = await gateway.search(QUERY, 5, {
      project: 'other',
      scopes: ['project'],
      workspaceScope: { sourceIds: ['g'], includeGlobal: true },
    });
    assert.deepEqual(response.sources, ['g', 'global']);
    assert.equal(other.calls, 0);
    assert.equal(group.calls, 1);
    assert.equal(global.calls, 1);
  });

  it('单 source 输出仍为旧 6 字段（legacyHits，无 source/project/scope）', async () => {
    const { gateway } = fixture({ globalDisabled: true });
    const response = await gateway.search(QUERY, 5, scope(['g'], true));
    assert.equal(response.degraded, false);
    assert.equal(response.results.length > 0, true);
    for (const hit of response.results) {
      assert.deepEqual(
        Object.keys(hit).sort(),
        ['heading', 'lexical', 'rank', 'score', 'snippet', 'uri'],
      );
    }
    assert.equal(response.sources, undefined, '单 source 不输出 sources');
  });

  it('多 source 保留 globalWeight/globalQuota 语义（global 受 quota 限额）', async () => {
    const globalDocs = [doc('viking://kb/g1.md', 0.95), doc('viking://kb/g2.md', 0.94), doc('viking://kb/g3.md', 0.93)];
    const { gateway } = fixture({ globalDocs });
    const response = await gateway.search(QUERY, 5, scope(['g']));
    assert.equal(response.degraded, false);
    const globalHits = response.results.filter((hit) => hit.source === 'global');
    assert.equal(globalHits.length <= 2, true, 'globalQuota 默认 2');
    assert.ok(response.results.some((hit) => hit.source === 'g'));
  });

  it('字段缺省回归：旧 project/scopes 逻辑与输出逐字不变', async () => {
    const { gateway, group, other, global } = fixture();
    const response = await gateway.search(QUERY, 5, { project: 'mltrunk' });
    assert.deepEqual(response.sources, ['g', 'global']);
    assert.equal(group.calls, 1);
    assert.equal(global.calls, 1);
    assert.equal(other.calls, 0);
    const second = fixture();
    const onlyProject = await second.gateway.search(QUERY, 5, { project: 'mltrunk', scopes: ['project'] });
    assert.deepEqual(onlyProject.sources, undefined, '过滤后单 source 输出旧形状');
    assert.equal(second.global.calls, 0);
    const noSource = await gateway.search(QUERY, 5, { project: 'nobody', scopes: ['project'] });
    assert.equal(
      noSource.error,
      'no source for project/scopes: project=nobody, scopes=project',
    );
  });

  it('legacy client 构造也尊重 workspaceScope 过滤', async () => {
    const client = fakeClient([doc('viking://kb/legacy.md', 0.8)]);
    const gateway = new Gateway({ client, defaultProject: 'p', config: CONFIG });
    const hit = await gateway.search(QUERY, 5, scope(['default'], false));
    assert.equal(hit.degraded, false);
    assert.equal(hit.results.length > 0, true);
    assert.equal(client.calls, 1);
    const miss = await gateway.search(QUERY, 5, scope(['unknown'], false));
    assert.deepEqual(miss.results, []);
    assert.equal(miss.error, undefined);
    assert.equal(client.calls, 1, '无合格 source 不调用 legacy client');
  });
});
