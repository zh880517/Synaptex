/**
 * 进程内日志环形缓冲（P4-A）：把 `startService` 的 `info/error` 诊断行留在内存里，供
 * `GET /api/logs` 只读查看。方案见 `.tmp/m2/reports/p4-plan.md` §3。
 *
 * 四条硬约束：
 * 1. **纯内存、零 IO**：不写文件、不依赖 `dataDir`（构造期与运行期都不碰磁盘）。
 * 2. **永不抛**：缓冲自身异常绝不进调用方；`teeLog` 只吞**缓冲侧**异常，原 logger 的异常照常上抛
 *    （改造前语义不变）。
 * 3. **有界**：条数 500 / 字节 256KB / 单条 300 字符 / 单次视图 200 条 + 64KB；超限丢最旧并累计
 *    `dropped`（可见，不静默）。
 * 4. **脱敏**：`redactLogText` 复用 `settings/diff.ts#redactTextUserinfo`（单点）后再补令牌类规则，
 *    绝不把栈/请求头/密钥带进缓冲。
 */
import { redactTextUserinfo } from '../settings/diff.js';

/** 环上限（条）。 */
export const LOG_BUFFER_MAX_ENTRIES = 500;
/** 环上限（字节；计账口径 = message 的 UTF-8 字节 + 每条固定开销）。 */
export const LOG_BUFFER_MAX_BYTES = 256 * 1024;
/** 每条固定开销（`at`/`level`/JSON 标点）。 */
export const LOG_ENTRY_OVERHEAD_BYTES = 32;
/** 单条 message 上限（字符数，超出以 `…` 结尾）。与 P3 错误摘要同口径（300）。 */
export const LOG_LINE_CHARS = 300;
/** `limit` 缺省值（也是 0/负数/非法值的归一值）。 */
export const LOG_VIEW_LIMIT_DEFAULT = 200;
/** `limit` 硬上限。 */
export const LOG_VIEW_LIMIT_MAX = 200;
/** 单次视图 `lines` 的 JSON 字节上限。 */
export const LOG_VIEW_MAX_BYTES = 64 * 1024;

/** 写入通道（**不是**严重度：`level` 恒等于调用方用的那条通道）。 */
export type LogLevel = 'info' | 'error';

export interface LogEntry {
  readonly at: string;
  readonly level: LogLevel;
  readonly message: string;
}

export interface LogBufferSnapshot {
  /** 时间升序（旧 → 新）。 */
  readonly lines: LogEntry[];
  /** 本次生效的 limit（已钳位）。 */
  readonly limit: number;
  /** 当前环内条数（≤ maxEntries）。 */
  readonly total: number;
  /** 累计被容量挤掉的条数（单调递增）。 */
  readonly dropped: number;
  /** 本次不是完整历史：`dropped > 0` 或 `lines.length < total`。 */
  readonly truncated: boolean;
  /** 当前环内计账字节数。 */
  readonly bytes: number;
}

export interface LogBufferOptions {
  maxEntries?: number;
  maxBytes?: number;
  now?: () => Date;
}

/** tee 的旁路目标（只要求两个写方法，便于测试注入）。 */
export interface LogSink {
  info(message: unknown): void;
  error(message: unknown): void;
}

export interface LogBuffer extends LogSink {
  snapshot(limit?: unknown): LogBufferSnapshot;
  /** 当前条数（诊断/测试用，纯读）。 */
  readonly size: number;
}

/**
 * `limit` 钳位（镜像 P3 `clampHistoryLimit` 的口径）：number / 非空数字串 → 取整；
 * 非法、`<= 0`、缺省 → 200；`> 200` → 200。`?limit=0/-3/abc/空` 全部落默认值（HTTP 200，不报错）。
 */
export function clampLogLimit(raw: unknown): number {
  const value = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim() !== ''
      ? Number(raw)
      : Number.NaN;
  if (!Number.isFinite(value)) return LOG_VIEW_LIMIT_DEFAULT;
  const truncated = Math.trunc(value);
  if (truncated <= 0) return LOG_VIEW_LIMIT_DEFAULT;
  return Math.min(LOG_VIEW_LIMIT_MAX, truncated);
}

/** 令牌类脱敏（本模块新增；userinfo 仍走 `diff.ts` 的单点实现）。 */
const SK_TOKEN = /\bsk-[A-Za-z0-9_-]{6,}/g;
/**
 * `key=value` / `"key":"value"`（日志里常见 JSON 片段）→ `key=***`。
 * 键名后允许一个收尾引号（JSON 键），否则 `{"secret":"x"}` 这类行会漏。
 */
const KEY_TOKEN = /\b(api[-_]?key|apikey|secret|token|password|passwd|credential)\b"?\s*[:=]\s*("?)([^\s"',;}\]]+)\2/gi;
/**
 * `Authorization` / `Proxy-Authorization` 的**整段值**打码（F4）：不依赖 scheme，
 * 因此 `Bearer` / `Basic` / `Digest` / 未知 scheme 一律整体变 `***`（只遮蔽 scheme 会留下 base64/摘要）。
 * F7：键名后允许一个可选引号 —— 日志里的 JSON 片段 `{"authorization":"Basic …"}` 也必须命中。
 */
const AUTH_HEADER = /\b(authorization|proxy-authorization)\b"?\s*[:=]\s*[^\r\n]+/gi;
const BEARER_TOKEN = /\bbearer\s+[A-Za-z0-9._~+/=-]+/gi;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/**
 * 日志行清洗（顺序强制，见方案 §3.4）：取值 → userinfo 脱敏 → 令牌脱敏 → 控制字符 → 折叠空白
 * → 截断 300 → 空串兜底。`Error` 只取 `message`（**不采集栈**）。
 */
export function redactLogText(message: unknown): string {
  let raw: string;
  if (typeof message === 'string') raw = message;
  else if (message instanceof Error) raw = message.message;
  else {
    try {
      raw = String(message);
    } catch {
      raw = '';
    }
  }
  const redacted = redactTextUserinfo(raw)
    .replace(SK_TOKEN, 'sk-***')
    .replace(KEY_TOKEN, '$1=***')
    .replace(AUTH_HEADER, '$1: ***')
    .replace(BEARER_TOKEN, 'bearer ***')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const bounded = redacted.length <= LOG_LINE_CHARS
    ? redacted
    : `${redacted.slice(0, LOG_LINE_CHARS - 1)}…`;
  return bounded === '' ? '（空行）' : bounded;
}

function positiveInt(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const truncated = Math.trunc(raw);
  return truncated > 0 ? truncated : fallback;
}

/**
 * 创建内存环形缓冲。**构造期零 IO**，所有上限可注入（只服务测试/宿主）。
 */
export function createLogBuffer(options: LogBufferOptions = {}): LogBuffer {
  const maxEntries = positiveInt(options.maxEntries, LOG_BUFFER_MAX_ENTRIES);
  const maxBytes = positiveInt(options.maxBytes, LOG_BUFFER_MAX_BYTES);
  const now = options.now ?? (() => new Date());

  const entries: LogEntry[] = [];
  let bytes = 0;
  let dropped = 0;

  const dropOldest = (): void => {
    const removed = entries.shift();
    if (removed === undefined) return;
    bytes -= Buffer.byteLength(removed.message, 'utf8') + LOG_ENTRY_OVERHEAD_BYTES;
    if (bytes < 0) bytes = 0;
    dropped += 1;
  };

  const record = (level: LogLevel, message: unknown): void => {
    // 缓冲自身异常绝不进调用方：这里整体吞掉（`teeLog` 还有一层）。
    try {
      const text = redactLogText(message);
      entries.push({ at: now().toISOString(), level, message: text });
      bytes += Buffer.byteLength(text, 'utf8') + LOG_ENTRY_OVERHEAD_BYTES;
      // 至少保留 1 条：即使 maxBytes 比单条还小，也不会出现「刚写就空」。
      while ((entries.length > maxEntries || bytes > maxBytes) && entries.length > 1) {
        dropOldest();
      }
    } catch {
      // ignore：日志旁路不得影响原调用。
    }
  };

  return {
    info(message: unknown): void {
      record('info', message);
    },
    error(message: unknown): void {
      record('error', message);
    },
    snapshot(limit?: unknown): LogBufferSnapshot {
      const effectiveLimit = clampLogLimit(limit);
      const total = entries.length;
      const lines: LogEntry[] = [];
      // F2：预算要把 JSON 数组结构也算进去 —— `[` + `]` 两个字节，元素之间 1 个逗号。
      let used = 2;
      for (let index = entries.length - 1; index >= 0 && lines.length < effectiveLimit; index -= 1) {
        const entry = entries[index];
        if (entry === undefined) break;
        const copy: LogEntry = { at: entry.at, level: entry.level, message: entry.message };
        const cost = Buffer.byteLength(JSON.stringify(copy), 'utf8') + (lines.length === 0 ? 0 : 1);
        // 至少给 1 条：单条本身接近上限时也不返回空视图。
        if (lines.length > 0 && used + cost > LOG_VIEW_MAX_BYTES) break;
        used += cost;
        lines.push(copy);
      }
      lines.reverse();
      return {
        lines,
        limit: effectiveLimit,
        total,
        dropped,
        truncated: dropped > 0 || lines.length < total,
        bytes,
      };
    },
    get size(): number {
      return entries.length;
    },
  };
}

/**
 * tee：先写缓冲（异常吞掉），再**原样**调用 sink（不包 try/catch，保持改造前「原 logger 抛错照常上抛」）。
 */
export function teeLog(
  buffer: LogSink,
  level: LogLevel,
  sink: (message: string) => void,
): (message: string) => void {
  return (message: string): void => {
    try {
      if (level === 'info') buffer.info(message);
      else buffer.error(message);
    } catch {
      // 旁路异常不得影响原调用。
    }
    sink(message);
  };
}
