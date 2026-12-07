/**
 * T4 源设置门面测试夹具（非 `.test.ts`）。
 *
 * 用**真实** T2 settings 服务（备份/原子写/回滚/乐观锁全是真的）+ 真实 `IndexStoreHandle`，
 * 这样「保存只写 config.json」「重建只写 index.db」都能用磁盘字节/计数取证。
 * 临时目录只落 `<repo>/.tmp/tests`（`makeTempDir`）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createSlot } from '../../src/settings/hot-apply.js';
import { serializeConfig } from '../../src/settings/config-store.js';
import { createSettingsService } from '../../src/settings/service.js';
import type { SettingsService } from '../../src/settings/service.js';
import { createSourcesSettings } from '../../src/settings/sources.js';
import type { SourcesSettings, SourcesSettingsDeps } from '../../src/settings/sources.js';
import { createIndexHandle } from '../../src/service/index-store.js';
import type { IndexStoreHandle } from '../../src/service/index-store.js';
import { defaultConfig } from '../../src/config.js';
import type { AppConfig } from '../../src/types.js';
import { cleanupTempDir, makeTempDir } from './tmp.js';

export interface HarnessHandle {
  tag: string;
  config: AppConfig;
}

export interface SourcesHarnessOptions {
  /** 写入 config.json 的原始文档；`null`/缺省 = 不建文件。 */
  raw?: Record<string, unknown> | null;
  /** 直接注入的启动配置（绕过文件校验，用于「宿主注入了非法配置」场景）。 */
  initialConfig?: AppConfig;
  probe?: SourcesSettingsDeps['probe'];
  sectionsActive?: () => boolean;
  buildFailure?: (config: AppConfig) => Error | undefined;
}

export interface SourcesHarness {
  dir: string;
  file: string;
  settings: SettingsService<HarnessHandle>;
  index: IndexStoreHandle;
  sources: SourcesSettings;
  logs: string[];
  errors: string[];
  /** 当前磁盘文本（不存在时 `''`）。 */
  read(): string;
  dispose(): Promise<void>;
}

export function createSourcesHarness(options: SourcesHarnessOptions = {}): SourcesHarness {
  const dir = makeTempDir('t4-sources-');
  const file = path.join(dir, 'config.json');
  if (options.raw !== undefined && options.raw !== null) {
    writeFileSync(file, serializeConfig(options.raw), 'utf8');
  }

  const logs: string[] = [];
  const errors: string[] = [];
  const initialConfig = options.initialConfig
    ?? (options.raw === undefined || options.raw === null ? defaultConfig() : undefined);
  const index = createIndexHandle(dir);
  const slot = createSlot<HarnessHandle>({ tag: 'initial', config: initialConfig ?? defaultConfig() });

  const settings = createSettingsService<HarnessHandle>({
    configPath: file,
    dataDir: dir,
    components: slot,
    ...(initialConfig === undefined ? {} : { initialConfig }),
    build: (config) => {
      const failure = options.buildFailure?.(config);
      if (failure !== undefined) throw failure;
      return { tag: `build-${config.sources?.length ?? 0}`, config };
    },
    dispose: () => undefined,
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
  });

  const sources = createSourcesSettings({
    settings,
    index,
    ...(options.probe === undefined ? {} : { probe: options.probe }),
    ...(options.sectionsActive === undefined ? {} : { sectionsActive: options.sectionsActive }),
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
  });

  return {
    dir,
    file,
    settings,
    index,
    sources,
    logs,
    errors,
    read: () => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return '';
      }
    },
    async dispose(): Promise<void> {
      try {
        await settings.dispose();
      } finally {
        index.close();
        cleanupTempDir(dir);
      }
    },
  };
}
