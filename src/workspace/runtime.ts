/**
 * workspace 运行期装配（plan.md §3.6）：store + CodeGraph 检测器 + 代码工具后端。
 * 在 `startService` / CLI `commandMcp` 构造一次并跨设置热应用复用（CodeGraph 正缓存不丢）。
 * 构造期零 IO：不读工作区配置、不探测 CLI。
 */
import path from 'node:path';
import { WorkspaceKnowledge } from './knowledge.js';
import type { FileOps, TimerApi } from '../settings/types.js';
import { createCodeGraphBackend, type CodeGraphBackend } from './codegraph.js';
import {
  createCodeGraphDetector,
  type CodeGraphDetector,
  type CodeGraphDetectorOptions,
  type CommandRunner,
} from './detect.js';
import { createGrepBackend, type GrepBackend } from './grep.js';
import { UNLIMITED_WORKSPACE_TOOL_TIMEOUT_MS } from '../answer/defaults.js';
import { WORKSPACES_FILE_NAME, WorkspacesStore } from './store.js';
import type { WorkspaceConfigStore } from './config-store.js';

export interface WorkspaceRuntime {
  knowledge: WorkspaceKnowledge;
  store: WorkspacesStore;
  detector: CodeGraphDetector;
  codeGraph: CodeGraphBackend;
  grep: GrepBackend;
}

export interface WorkspaceRuntimeOptions {
  knowledge?: WorkspaceKnowledge;
  dataDir: string;
  log?: (line: string) => void;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  arch?: string;
  commandRunner?: CommandRunner;
  exists?: (p: string) => boolean;
  now?: () => number;
  fs?: FileOps;
  timers?: TimerApi;
  /** 测试注入：覆盖默认构造的 store / detector / 后端。 */
  store?: WorkspacesStore;
  detector?: CodeGraphDetector;
  codeGraphBackend?: CodeGraphBackend;
  grepBackend?: GrepBackend;
  /** 正式工作区 DSH 使用不设单工具超时的后端，测试默认保留有限超时。 */
  unboundedTools?: boolean;
  /** 服务正式装配时与项目登记、授权共用同一份工作区配置。 */
  workspaceConfig?: WorkspaceConfigStore;
}

export function createWorkspaceRuntime(options: WorkspaceRuntimeOptions): WorkspaceRuntime {
  const store = options.store ?? new WorkspacesStore({
    file: path.join(options.dataDir, WORKSPACES_FILE_NAME),
    ...(options.workspaceConfig === undefined ? {} : { config: options.workspaceConfig }),
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.log === undefined ? {} : { log: options.log }),
  });

  let detector = options.detector;
  if (detector === undefined) {
    const detectorOptions: CodeGraphDetectorOptions = {
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.arch === undefined ? {} : { arch: options.arch }),
      ...(options.commandRunner === undefined ? {} : { run: options.commandRunner }),
      ...(options.exists === undefined ? {} : { exists: options.exists }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.log === undefined ? {} : { log: options.log }),
    };
    detector = createCodeGraphDetector(detectorOptions);
  }

  const codeGraph = options.codeGraphBackend ?? createCodeGraphBackend({
    detector,
    ...(options.commandRunner === undefined ? {} : { run: options.commandRunner }),
    ...(options.unboundedTools ? { timeoutMs: UNLIMITED_WORKSPACE_TOOL_TIMEOUT_MS } : {}),
    ...(options.log === undefined ? {} : { log: options.log }),
  });

  const grep = options.grepBackend ?? createGrepBackend({
    ...(options.commandRunner === undefined ? {} : { run: options.commandRunner }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.exists === undefined ? {} : { exists: options.exists }),
    ...(options.unboundedTools ? { timeoutMs: UNLIMITED_WORKSPACE_TOOL_TIMEOUT_MS } : {}),
    ...(options.log === undefined ? {} : { log: options.log }),
  });

  const knowledge = options.knowledge ?? new WorkspaceKnowledge({
    log: options.log,
    dataDir: options.dataDir,
    ...(options.workspaceConfig === undefined ? {} : { workspaceConfig: options.workspaceConfig }),
  });
  return { store, detector, codeGraph, grep, knowledge };
}
