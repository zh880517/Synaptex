/**
 * R6（CR-5）· 真实装配验证：配置导出/备份不含 workspaces.json。
 *
 * 用真实 `startService` + 临时 dataDir（写 config.json + workspaces.json），
 * 经真实 settings.save 触发生成 config.json 备份，再请求：
 * - GET /api/settings/export?what=config：导出文本不含 workspace 路径 / `workspaces` / `group`；
 * - GET /api/settings/backups（及下载）：只列 config.json 备份，不列 workspaces*.bak，下载内容不含映射。
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { startService, type ServiceHandle } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, KbSourceConfig, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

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

describe('R6 真实装配：配置导出/备份不含 workspaces', () => {
  it('导出与备份只含 config.json；workspaces 路径/键/伪造备份均不出现', async () => {
    const dataDir = makeTempDir('ws-export-backup-');
    const workspace = makeTempDir('ws-export-workspace-');
    let service: ServiceHandle | undefined;
    try {
      const config: AppConfig = {
        ...defaultConfig(),
        sources: [
          source('g1', 'project', 'viking://kb/g1'),
          source('g2', 'global', 'viking://kb/g2-old'),
        ],
        defaultProject: 'p1',
      };
      writeFileSync(path.join(dataDir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      writeFileSync(
        path.join(dataDir, 'workspaces.json'),
        `${JSON.stringify({
          version: 1,
          workspaces: [{ path: workspace, group: 'g1' }],
        }, null, 2)}\n`,
        'utf8',
      );
      // 伪造一个 workspaces.json 备份文件：备份列表/下载都必须忽略它。
      const fakeWorkspaceBackup = 'workspaces.json.bak-20261216120000';
      writeFileSync(
        path.join(dataDir, fakeWorkspaceBackup),
        `{"workspaceCanary":"${workspace}"}\n`,
        'utf8',
      );

      const gateway: GatewayRunner = {
        async search(query): Promise<SearchResponse> {
          return { query, results: [], latencyMs: 1, degraded: false };
        },
      };
      service = await startService({
        config,
        dataDir,
        port: 0,
        lockFile: null,
        createGateway: () => gateway,
        createAnswer: () => undefined,
        createMemoryTools: () => [],
        log: null,
        info: () => undefined,
        error: () => undefined,
      });
      const handle = service;

      // 真实 settings 保存 → 生成 config.json 备份（并改写 config.json 触发 config backup）。
      const saved = await handle.sources.save({
        mode: 'multi',
        sources: [
          source('g1', 'project', 'viking://kb/g1'),
          source('g2', 'global', 'viking://kb/g2-new'),
        ],
        defaultProject: 'p1',
      });
      assert.equal(saved.applied, true);
      assert.equal(saved.noop, false);

      // ① 导出：真实脱敏配置导出，不含 workspace 路径 / workspaces / group 键。
      const exportResp = await fetch(`${handle.url}/api/settings/export?what=config`);
      assert.equal(exportResp.status, 200);
      const exportText = await exportResp.text();
      const exported = JSON.parse(exportText) as Record<string, unknown>;
      assert.equal('workspaces' in exported, false, '导出不得含 workspaces 键');
      assert.equal(exportText.includes(workspace), false, '导出不得含 workspace 路径');
      assert.equal(/"group"/.test(exportText), false, '导出不得含 workspace group 映射');
      assert.equal(exportText.includes(fakeWorkspaceBackup), false);

      // ② 备份列表：只包含真实 config.json 备份，不含 workspaces 文件/伪造备份。
      const listResp = await fetch(`${handle.url}/api/settings/backups`);
      assert.equal(listResp.status, 200);
      const backups = await listResp.json() as Array<{ name: string; size: number; createdAt: string }>;
      assert.ok(backups.length >= 1, '保存应至少产生一条 config.json 备份');
      for (const item of backups) {
        assert.match(item.name, /^config\.json\.bak-\d{14}(?:-\d+)?$/);
        assert.equal(item.name.includes('workspaces'), false);
      }
      assert.equal(backups.some((item) => item.name === fakeWorkspaceBackup), false);

      // ③ 下载真实 config 备份：200，内容不含 workspace 路径或 workspaces 键。
      const configBackup = backups.find((item) => item.name.startsWith('config.json.bak-'))!;
      const downloadResp = await fetch(
        `${handle.url}/api/settings/backups/download?name=${encodeURIComponent(configBackup.name)}`,
      );
      assert.equal(downloadResp.status, 200);
      const backupText = await downloadResp.text();
      assert.equal(backupText.includes(workspace), false);
      assert.equal(/"workspaces"/.test(backupText), false);

      // ④ 伪造的 workspaces 备份不可下载（不在名单内 → 400 EINVALID）。
      const badDownload = await fetch(
        `${handle.url}/api/settings/backups/download?name=${encodeURIComponent(fakeWorkspaceBackup)}`,
      );
      assert.equal(badDownload.status, 400);
      assert.equal(((await badDownload.json()) as { error?: { code?: string } }).error?.code, 'EINVALID');

      // ⑤ 磁盘上 workspaces.json 仍在，且没有任何由保存产生的 workspaces 备份。
      const files = readdirSync(dataDir);
      assert.equal(files.includes('workspaces.json'), true);
      assert.equal(
        files.some((name) => name.startsWith('workspaces.json.bak-') && name !== fakeWorkspaceBackup),
        false,
        '保存配置不得备份 workspaces.json',
      );
      // workspaces.json 内容未被配置保存改写。
      const mapping = JSON.parse(readFileSync(path.join(dataDir, 'workspaces.json'), 'utf8')) as {
        workspaces: Array<{ path: string; group: string }>;
      };
      assert.deepEqual(mapping.workspaces, [{ path: workspace, group: 'g1' }]);
    } finally {
      if (service !== undefined) await service.close();
      cleanupTempDir(workspace);
      cleanupTempDir(dataDir);
    }
  });
});
