/**
 * Settings 服务的数据契约：配置快照 / patch / diff / 可注入依赖 / 运行期句柄槽。
 *
 * 本文件只放纯类型与常量，**无运行期逻辑**、不 import 任何业务模块（只 import `../types.js`
 * 的纯类型），因此可以被 `src/config.ts` 间接依赖而不产生循环。
 *
 * 设计要点（见 `.tmp/m2/reports/t2-plan.md` §2/§3）：
 * - 双视图：`raw` 是磁盘 JSON 原样（未知字段全保留），`config` 是完整校验后的有效配置。
 * - 写路径只经 `mergeDocument` + `parseConfig`（单一校验入口），不存在「能存不能读」。
 * - `FileOps` / `TimerApi` 可注入，用于失败注入测试与确定性时间。
 */
import type {
  AnswerConfig,
  AppConfig,
  FederationConfig,
  GatewayConfig,
  KbSourceConfig,
  LlmConfig,
  MemoryToolConfig,
} from '../types.js';

/**
 * 可写配置段白名单：未知段名一律 `EINVALID`（防止拼错键永久滞留在 config.json）。
 * Phase 2 若新增记忆查询开关，作为独立 section 追加；采集键（enabled/autoCapture）永不由本服务写。
 */
export const SETTINGS_SECTIONS = [
  'llm',
  'answer',
  'gateway',
  'openviking',
  'sources',
  'defaultProject',
  'server',
  'memoryTools',
  'federation',
] as const;

export type SettingsSectionName = (typeof SETTINGS_SECTIONS)[number];

/** 字段级错误（settings 层与 HTTP 层共用）。 */
export interface FieldError {
  /** 配置路径，如 `llm.reasoningEffort`；JSON 语法错误/整份文档非法时为空串。 */
  path: string;
  message: string;
}

/** 只读磁盘文档快照（`config-store` 产出，无校验）。 */
export interface ConfigDocument {
  readonly file: string;
  readonly exists: boolean;
  /** 原始文本；文件不存在时 `''`。 */
  readonly text: string;
  /** `JSON.parse` 后的原始对象；未知顶层/嵌套键原样保留。文件不存在或非对象时 `{}`。 */
  readonly raw: Readonly<Record<string, unknown>>;
  /** `sha256(text)` 前 16 hex；文件不存在时为空文本摘要。 */
  readonly digest: string;
  readonly mtimeMs: number | null;
  readonly sizeBytes: number;
}

/** 磁盘快照：`config` 为「完整校验后的有效配置」，文档非法时为 `undefined`。 */
export interface SettingsSnapshot extends ConfigDocument {
  readonly config: AppConfig | undefined;
  /** 校验失败字段（含 JSON 语法错误时 path=''）。 */
  readonly invalid: readonly FieldError[];
  readonly source: 'file' | 'initial';
}

/**
 * 单个 section 的 patch。
 * - 对象：递归深合并（未出现的键不改）；
 * - 数组：整体替换；
 * - `null`：删除该键（回到派生/默认语义）；
 * - `undefined`/缺省：不动。
 */
export interface SettingsPatch {
  readonly sections: Partial<{
    llm: Partial<LlmConfig>;
    answer: Partial<Omit<AnswerConfig, 'budget'>> & { budget?: Partial<AnswerConfig['budget']> };
    gateway: Partial<GatewayConfig>;
    openviking: Partial<AppConfig['openviking']>;
    server: Partial<AppConfig['server']>;
    sources: KbSourceConfig[] | null;
    defaultProject: string | null;
    memoryTools: MemoryToolConfig[] | null;
    federation: FederationConfig | null;
  }>;
  /** 乐观锁：客户端读到的 `snapshot.digest`；不匹配 → `ECONFLICT`。 */
  readonly expectedDigest?: string;
}

export interface ConfigDiffEntry {
  /** 配置路径，如 `llm.reasoningEffort` / `sources` / `memoryTools[0].env.TOKEN`。 */
  path: string;
  kind: 'value' | 'added' | 'removed' | 'array';
  /** 已脱敏（敏感值替换为 `'***'`）。 */
  before?: unknown;
  after?: unknown;
  beforeCount?: number;
  afterCount?: number;
  sensitive?: true;
}

export interface ConfigDiff {
  changed: ConfigDiffEntry[];
  truncated: boolean;
}

export interface ApplySettingsResult {
  applied: true;
  /** true = 与现有文档等价，未写盘、未建组件、未切换。 */
  noop: boolean;
  /** 变化的配置路径（去重、文档顺序）。 */
  changed: string[];
  diff: ConfigDiff;
  /** 无备份（首次创建/同值）时缺省。 */
  backupPath?: string;
  /** 新文档摘要（noop 时为原文档摘要）。 */
  digest: string;
  /** 旧组件 dispose 超时（新配置已生效，不回滚）。 */
  disposeTimedOut: boolean;
  /** 旧组件 dispose 抛错（新配置已生效，不回滚）。 */
  disposeError?: string;
  /** T2/T3 均为热应用。 */
  requiresRestart: false;
}

/**
 * 文件系统可注入子集：默认实现 = `node:fs` 同步 API。
 * 失败注入测试通过包装它模拟 rename EPERM / write ENOSPC / 读回截断等真实错误。
 */
export interface FileOps {
  exists(file: string): boolean;
  mkdirp(dir: string): void;
  readText(file: string): string;
  readBytes(file: string): Uint8Array;
  stat(file: string): { mtimeMs: number; size: number };
  open(file: string, flags: 'wx' | 'r', mode?: number): number;
  write(fd: number, data: string): void;
  fsync(fd: number): void;
  close(fd: number): void;
  rename(from: string, to: string): void;
  unlink(file: string): void;
  readdir(dir: string): string[];
}

export interface TimerApi {
  now(): Date;
  /** 同步重试等待（缺省 `Atomics.wait`，只在失败重试路径使用）。 */
  sleep(ms: number): void;
  /** 超时定时器；测试注入假实现避免真等。 */
  setTimer(fn: () => void, ms: number): { cancel(): void };
}

/** T3/T4 复用的运行期句柄形状（不依赖 `src/service` 类型，避免反向依赖）。 */
export interface DisposableLike {
  dispose?(): Promise<void> | void;
}

/** 热应用句柄（T3 = gateway + answer + memoryTools；T4 只重建 gateway 亦可）。 */
export interface ServiceComponents<A extends DisposableLike = DisposableLike> {
  config: AppConfig;
  /** 结构上兼容 `GatewayRunner`；T3 收窄。 */
  gateway: unknown;
  answer?: A;
  memoryTools: readonly unknown[];
  defaultProject?: string;
}
