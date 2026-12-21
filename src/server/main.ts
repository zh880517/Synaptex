/**
 * 服务进程入口：`node dist/src/server/main.js`（`npm run serve` / 托盘宿主）。
 *
 * 只做 env 解析（SYNAPTEX_HOME / SYNAPTEX_PORT）→ `startService` → 等 SIGINT/SIGTERM →
 * 退出码；不解析 CLI 参数、不组装业务对象。
 *
 * **import 无副作用**：只有本文件被直接执行时才运行 `runServe()`；
 * 直接运行判定用 `import.meta.url` vs `process.argv[1]`（Windows 盘符/路径大小写不敏感比较）。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startService } from '../service/index.js';
import type { ServiceHandle } from '../service/index.js';
import { waitForShutdownSignals } from '../service/index.js';

/** 退出码：0=优雅退出；1=启动失败；2=env 非法。 */
export class ServeEnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServeEnvError';
  }
}

/** 解析 SYNAPTEX_PORT；未设置/空串 → {}；非法 → throw ServeEnvError。 */
export function parseServeEnv(env: NodeJS.ProcessEnv): { port?: number } {
  const raw = env.SYNAPTEX_PORT;
  if (raw === undefined) return {};
  const text = raw.trim();
  if (text === '') return {};
  if (!/^\d+$/.test(text)) {
    throw new ServeEnvError(`SYNAPTEX_PORT 需为 1..65535 的整数，实际: ${raw}`);
  }
  const port = Number(text);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new ServeEnvError(`SYNAPTEX_PORT 需为 1..65535 的整数，实际: ${raw}`);
  }
  return { port };
}

export interface ServeRunOptions {
  env?: NodeJS.ProcessEnv;
  info?: (message: string) => void;
  error?: (message: string) => void;
}

/** 入口主流程：env → startService → 等信号 → 退出码。 */
export async function runServe(options: ServeRunOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const info = options.info ?? ((message: string) => console.log(message));
  const error = options.error ?? ((message: string) => console.error(message));

  let port: number | undefined;
  try {
    ({ port } = parseServeEnv(env));
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  const home = env.SYNAPTEX_HOME?.trim();
  let service: ServiceHandle;
  // /api/shutdown 可能早于 waitForShutdownSignals 注册（启动日志期间）到达：先缓存，注册时补触发。
  let pendingShutdownReason: string | undefined;
  let requestShutdown: ((reason: string) => void) | undefined;
  try {
    service = await startService({
      ...(home === undefined || home === '' ? {} : { dataDir: path.resolve(home) }),
      ...(port === undefined ? {} : { port }),
      info,
      error,
      onShutdownRequested: () => {
        if (requestShutdown !== undefined) {
          requestShutdown('HTTP /api/shutdown');
        } else {
          pendingShutdownReason = 'HTTP /api/shutdown';
        }
      },
    });
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  info(`数据目录: ${service.dataDir}`);
  info('按 Ctrl+C 停止');
  return waitForShutdownSignals(service.close, {
    info,
    register: (request) => {
      requestShutdown = request;
      if (pendingShutdownReason !== undefined) request(pendingShutdownReason);
    },
  });
}

/** Windows 上盘符/路径大小写可能不同（`d:\` vs `D:\`），比较前统一小写。 */
function sameUrl(a: string, b: string): boolean {
  if (a === b) return true;
  return process.platform === 'win32' && a.toLowerCase() === b.toLowerCase();
}

const invokedDirectly = process.argv[1] !== undefined
  && sameUrl(import.meta.url, pathToFileURL(path.resolve(process.argv[1])).href);

if (invokedDirectly) {
  process.exitCode = await runServe();
}
