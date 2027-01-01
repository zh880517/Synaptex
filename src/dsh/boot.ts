import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir } from '../config.js';

/**
 * 内嵌 DSH 最小核心启动（不装 umbrella，不依赖 dsh/profile-boot）。
 *
 * 所有 @deepseek-ai/* 只在这里动态 import；缺少 DSH 依赖时给出明确错误，
 * 不影响 M0 的纯检索路径。profile 目录随包发布（profiles/synaptex）。
 */

export interface DshBootOptions {
  dshHome?: string;
  profileDir?: string;
  installAnchor?: string;
  log?: (message: string) => void;
}

export interface DshRuntime {
  readonly ctx: any;
  dispose(): Promise<void>;
}

const DEFAULT_PROFILE_DIR = fileURLToPath(new URL('../../../profiles/synaptex/', import.meta.url));
const DEFAULT_INSTALL_ANCHOR = fileURLToPath(new URL('../../../package.json', import.meta.url));
let dshBootTail: Promise<void> = Promise.resolve();

/** DSH 启动阶段需要读全局 DSH_HOME，因此串行化这段环境覆盖并在启动完成后恢复。 */
async function withDshHome<T>(dshHome: string, run: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const previous = dshBootTail;
  dshBootTail = new Promise<void>(resolve => { release = resolve; });
  await previous;
  const oldValue = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  try {
    return await run();
  } finally {
    if (oldValue === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldValue;
    release();
  }
}

function environmentSnapshot(): any {
  const entry = (name: string): any => {
    const value = process.env[name];
    return value === undefined ? undefined : { value, source: 'process' as const };
  };
  return {
    get: entry,
    getFrom: (name: string, sources: readonly string[]) =>
      sources.includes('process') ? entry(name) : undefined,
  };
}

function findPackageDir(): string {
  // dist/src/dsh/boot.js -> package root
  return fileURLToPath(new URL('../../../', import.meta.url));
}

export async function bootDsh(options: DshBootOptions = {}): Promise<DshRuntime> {
  const log = options.log ?? ((message: string) => console.error(message));
  const root = findPackageDir();
  const dshHome = path.resolve(options.dshHome ?? path.join(dataDir(), 'dsh-home'));
  const profileDir = path.resolve(options.profileDir ?? DEFAULT_PROFILE_DIR);
  const installAnchor = path.resolve(options.installAnchor ?? DEFAULT_INSTALL_ANCHOR);

  if (!existsSync(installAnchor)) throw new Error(`找不到 install anchor: ${installAnchor}`);
  if (!existsSync(profileDir)) throw new Error(`找不到 DSH profile: ${profileDir}`);
  mkdirSync(dshHome, { recursive: true });
  return withDshHome(dshHome, async () => {
  let appBoot: any;
  let cmdline: any;
  let launchEnvironment: any;
  let homePaths: any;
  try {
    appBoot = await import('@deepseek-ai/dsh-app-boot');
    cmdline = await import('@deepseek-ai/dsh-cmdline');
    launchEnvironment = await import('@deepseek-ai/dsh-launch-environment');
    homePaths = await import('@deepseek-ai/dsh-home-paths');
  } catch (error) {
    throw new Error(
      `内嵌 DSH 依赖缺失或不完整（请在包内安装最小核心依赖）: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const profile = appBoot.loadProfileDirectory('dsh', profileDir, installAnchor);
  appBoot.reportSkippedBundles('dsh', profile);
  writeFileSync(path.join(profile.dir, 'cordis.yml'), '[]\n', 'utf8');

  const resolution = await appBoot.createRuntimeResolution({ installAnchor, profile });
  const profileContext = {
    name: 'synaptex',
    dir: profile.dir,
    patchPath: profile.patchPath,
    installAnchor,
    cwd: root,
    home: homePaths.resolveDshHome(),
    startedBundles: profile.layers.map((layer: any) => layer.packageName),
    // dsh-app-boot 0.4 expects the command-line overlay field by this name.
    // There are no external overlays for the embedded Synaptex profile.
    overlayPaths: [],
    telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
  };
  const patches = appBoot.readProfilePatches('dsh', profileContext, profile);

  let ready = false;
  const readyListeners: Array<() => void> = [];
  const appReady = {
    onReady(listener: () => void): () => void {
      if (ready) {
        listener();
        return () => undefined;
      }
      readyListeners.push(listener);
      return () => undefined;
    },
  };
  const commitReady = (): void => {
    if (ready) return;
    ready = true;
    for (const listener of readyListeners.splice(0)) listener();
  };

  log(`DSH profile=${profile.name} bundles=${profileContext.startedBundles.join(',')} home=${dshHome}`);
  let ctx: any;
  try {
    ctx = await appBoot.boot(
      'dsh',
      path.join(profile.dir, 'cordis.yml'),
      patches,
      async (hostCtx: any) => {
        hostCtx.provide('profileContext', profileContext);
        hostCtx.provide(launchEnvironment.DSH_LAUNCH_ENVIRONMENT_KEY, environmentSnapshot());
        await hostCtx.plugin(appBoot.PluginPackages, { resolution });
        cmdline.provideCmdline(hostCtx, {
          args: [],
          exit: (code: number) => { process.exitCode = code; },
          ready: appReady,
        });
      },
    );
  } catch (error) {
    throw new Error(`DSH 启动失败: ${error instanceof Error ? error.message : String(error)}`);
  }
  commitReady();
  log('DSH boot 完成');
  return {
    ctx,
    async dispose(): Promise<void> {
      await ctx?.fiber?.dispose?.();
    },
  };
  });
}

/** `dsh-check` 的选项：显式传运行时渲染的 profile（I-6），不再默认回落到包内 profile。 */
export interface CheckDshOptions {
  /** 运行时 profile 目录（`<dataDir>/dsh-profile`）。 */
  profileDir?: string;
  /** DSH home（`<dataDir>/dsh-home`）。 */
  dshHome?: string;
  /** 测试注入：缺省 `bootDsh`（不真 boot 也能断言路径拼装）。 */
  boot?: typeof bootDsh;
}

/** 只读自检：启动、列出关键服务、释放；供 CLI `dsh-check` 使用。 */
export async function checkDsh(
  options: CheckDshOptions = {},
): Promise<{ services: Record<string, boolean>; profileDir?: string }> {
  const boot = options.boot ?? bootDsh;
  const runtime = await boot({
    ...(options.dshHome === undefined ? {} : { dshHome: options.dshHome }),
    ...(options.profileDir === undefined ? {} : { profileDir: options.profileDir }),
  });
  try {
    const services: Record<string, boolean> = {};
    for (const name of ['agents', 'llm', 'tools', 'systemPrompt']) {
      try {
        services[name] = runtime.ctx?.get?.(name) !== undefined;
      } catch {
        services[name] = false;
      }
    }
    return {
      services,
      ...(options.profileDir === undefined ? {} : { profileDir: options.profileDir }),
    };
  } finally {
    await runtime.dispose();
  }
}
