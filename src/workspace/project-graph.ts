import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { validateMarkdownRoot } from '../kb/markdown.js';
import {
  defaultCommandRunner, isCodeGraphIndexStale, isProjectIndex, locateCodeGraphCli,
  parseCodeGraphStatus, runCommand, type CodeGraphCommand, type CommandRunner,
} from './detect.js';
import { normalizeWorkspacePath, workspacePathKey } from './store.js';

export interface ProjectGraphStatus {
  enabled: boolean;
  running: boolean;
  canInitialize?: boolean;
  message: string;
}

const DEFAULT_STATUS_MS = 60_000;
const MAX_STATUS_MS = 120_000;
const INIT_MS = 30 * 60_000;
const inactive = (message: string, canInitialize = false): ProjectGraphStatus =>
  ({ enabled: false, running: false, message, canInitialize });
const initializing = (): ProjectGraphStatus => ({ enabled: false, running: true, message: '正在建立代码索引…' });

/** 防止通过工作区链接、SQLite 辅助文件或 .gitignore 写到项目之外。 */
function safeIndex(root: string): boolean {
  if (validateMarkdownRoot(root) || path.relative(root, realpathSync.native(root)) !== '') return false;
  const custom = process.env.CODEGRAPH_DIR?.trim();
  if (custom && (custom === '.' || custom.includes('..') || /[\\/:]/.test(custom))) return false;
  for (const name of custom ? [custom] : ['.codegraph', '.codegraph-wsl']) {
    const dir = path.join(root, name);
    const folder = lstatSync(dir, { throwIfNoEntry: false });
    if (!folder) continue;
    if (!folder.isDirectory() || folder.isSymbolicLink()) return false;
    for (const file of ['codegraph.db', 'codegraph.db-wal', 'codegraph.db-shm', 'codegraph.db-journal', '.gitignore', 'writer.pid']) {
      const info = lstatSync(path.join(dir, file), { throwIfNoEntry: false });
      if (info && (!info.isFile() || info.nlink !== 1)) return false;
    }
  }
  return true;
}

/** 概览只查看状态，不执行请求期的自动 sync。只有显式启用才允许 init。 */
export class ProjectGraph {
  private readonly running = new Map<string, Promise<ProjectGraphStatus>>();
  /** 同一工作区的只读状态检查单飞，避免并发 CLI 进程争抢同一个 SQLite 索引。 */
  private readonly statusInFlight = new Map<string, Promise<ProjectGraphStatus>>();
  private readonly statusTimeoutMs: number;

  constructor(
    private readonly locate: () => CodeGraphCommand | undefined = locateCodeGraphCli,
    private readonly run: CommandRunner = defaultCommandRunner,
    options: { statusTimeoutMs?: number } = {},
  ) {
    const configured = Number(process.env.SYNAPTEX_CODEGRAPH_STATUS_TIMEOUT_MS);
    this.statusTimeoutMs = options.statusTimeoutMs !== undefined
      ? Math.max(1, Math.min(MAX_STATUS_MS, Math.floor(options.statusTimeoutMs)))
      : Number.isInteger(configured) && configured > 0 && configured <= MAX_STATUS_MS
        ? configured
        : DEFAULT_STATUS_MS;
  }

  async status(root: string): Promise<ProjectGraphStatus> {
    const key = workspacePathKey(root);
    if (this.running.has(key)) return initializing();
    const existing = this.statusInFlight.get(key);
    if (existing !== undefined) return existing;
    const task = this.check(normalizeWorkspacePath(root), false).then(result => (
      this.running.has(key) ? initializing() : result
    )).finally(() => {
      if (this.statusInFlight.get(key) === task) this.statusInFlight.delete(key);
    });
    this.statusInFlight.set(key, task);
    return task;
  }

  async enable(root: string): Promise<ProjectGraphStatus> {
    const key = workspacePathKey(root);
    const existing = this.running.get(key);
    if (existing) return existing;
    const task = this.check(normalizeWorkspacePath(root), true).finally(() => this.running.delete(key));
    this.running.set(key, task);
    return task;
  }

  private async check(root: string, enable: boolean): Promise<ProjectGraphStatus> {
    try {
      if (!safeIndex(root)) return inactive('请检查工作区与 CodeGraph 目录，不能使用链接或用户根目录。');
      const cli = this.locate();
      if (!cli) return inactive('服务未找到 CodeGraph CLI。请检查服务账户的 PATH 或设置 SYNAPTEX_CODEGRAPH_PATH，重启服务后刷新。');
      // 1.6.7 在禁用监听时会为 --yes 自动安装 Git 钩子。仅 init 允许开启 watcher，
      // status 必须保持只读，避免多个状态检查争抢大型 SQLite 索引。
      const run: CommandRunner = (command, args, options) => this.run(command, args, {
        ...options,
        env: {
          ...process.env,
          DO_NOT_TRACK: '1',
          CODEGRAPH_NO_WATCH: args.includes('init') ? '0' : '1',
          CODEGRAPH_FORCE_WATCH: args.includes('init') ? '1' : '0',
        },
      });
      const result = await runCommand(run, cli.command, [...cli.args, 'status', '--json', root], this.statusTimeoutMs);
      if (result.timedOut) return inactive('CodeGraph 状态检查超时，请稍后刷新。');
      const status = result.exitCode === 0 ? parseCodeGraphStatus(result.stdout) : undefined;
      if (typeof status?.initialized !== 'boolean') return inactive('无法读取 CodeGraph 状态，请检查服务账户的 CLI 路径、执行权限和索引。');
      if (status.initialized && isProjectIndex(status, root)) {
        if (status.rebuildInProgress === true) return initializing();
        const incomplete = ['indexing', 'failed', 'partial'].includes(String(status.index?.state));
        const message = incomplete ? '已启用，但上次索引未完成，请在工作区运行 codegraph index。'
          : status.index?.reindexRecommended === true ? '已启用，CodeGraph 建议全量重建代码索引。增量同步仅更新变更文件。'
          : isCodeGraphIndexStale(status) ? '已启用，索引有待同步的变更。' : '已启用';
        return { enabled: true, running: false, message };
      }
      if (!enable) return inactive('当前工作区尚未建立代码索引。', true);
      if (!safeIndex(root)) return inactive('CodeGraph 目录已变化，已停止初始化。');
      const init = await runCommand(run, cli.command, [...cli.args, 'init', '--yes', '--local-only', root], INIT_MS);
      if (init.timedOut) return inactive('CodeGraph 初始化超时，请刷新检查索引。');
      if (init.exitCode !== 0) return inactive('CodeGraph 初始化失败，请检查工作区权限和磁盘空间。', true);
      const confirmed = await this.check(root, false);
      return confirmed.enabled || confirmed.running ? confirmed : inactive('初始化后未能确认索引。' + confirmed.message);
    } catch {
      return inactive('无法访问工作区或 CodeGraph，请检查目录和权限。');
    }
  }
}
