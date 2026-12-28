/**
 * 设置页工作区映射门面（plan §3.1 / §5.3）：`view()` + `save(input)`。
 *
 * - 视图形状固定 `{version, workspaces:[{path, group}], digest}`；GET/HEAD 不写盘；
 * - 保存：组存在性以 `resolveSources(settings.config())` 实时校验（热应用后天然生效）；
 * - 存储/校验/原子写复用 `WorkspacesStore`（同一实例可被 WorkspaceRuntime 复用）。
 */
import path from 'node:path';
import { resolveSources } from '../config.js';
import { SettingsError } from '../settings/errors.js';
import type { FileOps, TimerApi } from '../settings/types.js';
import type { AppConfig } from '../types.js';
import {
  WORKSPACES_FILE_NAME,
  WorkspacesStore,
  type WorkspaceEntry,
  type WorkspacesView,
} from './store.js';

export interface WorkspacesSettingsDeps {
  settings: { config(): AppConfig };
  /** 缺省兼容文件 `<dataDir>/workspaces.json`；正式服务由 runtime 注入集中式 store。 */
  file?: string;
  dataDir?: string;
  store?: WorkspacesStore;
  fs?: FileOps;
  timers?: TimerApi;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
}

export interface WorkspacesSettings {
  view(): WorkspacesView;
  save(input: unknown): WorkspacesView;
}

export function createWorkspacesSettings(deps: WorkspacesSettingsDeps): WorkspacesSettings {
  const file = deps.file
    ?? deps.store?.file
    ?? (deps.dataDir === undefined ? undefined : path.join(deps.dataDir, WORKSPACES_FILE_NAME));
  if (file === undefined && deps.store === undefined) {
    throw new Error('createWorkspacesSettings 需要 file、dataDir 或 store');
  }
  const store = deps.store ?? new WorkspacesStore({
    file: file as string,
    ...(deps.fs === undefined ? {} : { fs: deps.fs }),
    ...(deps.timers === undefined ? {} : { timers: deps.timers }),
    ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  });

  const sourceIds = (): string[] => {
    try {
      return resolveSources(deps.settings.config()).map((source) => source.id);
    } catch {
      throw new SettingsError('工作区映射保存失败：当前 source 配置无效，无法校验组。', {
        code: 'EINVALID',
        fields: [{ path: 'workspaces', message: '当前 source 配置无效，无法校验组' }],
      });
    }
  };

  return {
    view: () => store.view(),
    save: (input: unknown): WorkspacesView => store.save(input, sourceIds()),
  };
}

/** 兼容旧命名（单数）。 */
export const createWorkspaceSettings = createWorkspacesSettings;

export type { WorkspacesView, WorkspaceEntry };
