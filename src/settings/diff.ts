/**
 * 配置文档字段级 diff + 脱敏（可观测，不泄漏密钥）。
 *
 * 输入是两份 **raw 文档**（不是 `AppConfig`）：未写进文件的默认值不会出现在 diff 里。
 * - 对象递归到叶子；新增/删除报 `added`/`removed`；
 * - 数组长度变化只报 `{kind:'array', beforeCount, afterCount}`（不 dump sources/memoryTools 全量）；
 *   长度不变时按元素递归（便于定位 `memoryTools[0].env.TOKEN` 这类变化并脱敏）；
 * - 敏感值替换为 `'***'`：末段键名命中 `SENSITIVE_KEY`、`memoryTools[*].{headers,env}.*`、
 *   字符串值是带 userinfo 的 URL（只脱敏 userinfo，保留 host/path 诊断信息）；
 * - 上限 `DIFF_MAX_ENTRIES` + `truncated`；日志行再截 120 字符。
 */
import type { ConfigDiff, ConfigDiffEntry } from './types.js';

export const DIFF_MAX_ENTRIES = 50;
export const SENSITIVE_KEY = /^(?:api[-_]?key|apikey|key|secret|token|password|passwd|credential|authorization)$/i;

const MEMORY_SECRET_PATH = /^memoryTools\[\d+\]\.(?:headers|env)(?:\.|$)/;
const LOG_LINE_MAX = 120;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 该配置路径的值是否敏感（决定是否替换为 '***'）。 */
export function isSensitivePath(path: string): boolean {
  if (MEMORY_SECRET_PATH.test(path)) return true;
  const segment = path.split('.').pop() ?? '';
  const key = segment.replace(/\[\d+\]$/, '');
  return SENSITIVE_KEY.test(key);
}

/** URL userinfo 脱敏：`http://u:p@h/x` → `http://***@h/x`；无法解析原样返回。 */
export function redactUrlUserinfo(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    // 解析失败也必须脱敏（审查 T4-F1）：`http://alice:s3cr3t@` 这类畸形 URL 会把凭据原样带出。
    return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1***@');
  }
  if (parsed.username === '' && parsed.password === '') return value;
  parsed.username = '***';
  parsed.password = '';
  return parsed.toString();
}

/**
 * 任意文本里的 URL userinfo 脱敏（`//u:p@h` → `//***@h`），**全局替换**。
 *
 * 与 `redactUrlUserinfo` 的分工：后者按 URL 解析（保留 host/path、只用于单个字段值）；
 * 本函数用于**错误摘要/日志**这类自由文本（里面可能夹着半截 URL），无法解析也必须脱敏。
 * 单点定义（P3 审查 F7）：`settings/sources.ts` 与 `settings/rebuild-monitor.ts` 都复用它。
 */
export function redactTextUserinfo(value: string): string {
  return value.replace(/\/\/[^/\s@]+@/g, '//***@');
}

/** 值脱敏：敏感 → '***'；字符串 URL → userinfo 脱敏；其余原样（对象/数组整体替换为占位描述）。 */
function redactValue(path: string, value: unknown): unknown {
  if (isSensitivePath(path)) return '***';
  if (typeof value === 'string') return redactUrlUserinfo(value);
  if (Array.isArray(value)) return `[${value.length} 项]`;
  if (isPlainObject(value)) return '[对象]';
  return value;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => key in right && deepEqual(left[key], right[key]));
  }
  return false;
}

function makeEntry(
  path: string,
  kind: ConfigDiffEntry['kind'],
  before: unknown,
  after: unknown,
  options: { hasBefore: boolean; hasAfter: boolean; sensitive: boolean },
): ConfigDiffEntry {
  const entry: ConfigDiffEntry = { path, kind };
  if (options.hasBefore) entry.before = options.sensitive ? '***' : redactValue(path, before);
  if (options.hasAfter) entry.after = options.sensitive ? '***' : redactValue(path, after);
  if (options.sensitive) entry.sensitive = true;
  return entry;
}

function collect(
  previous: unknown,
  next: unknown,
  prefix: string,
  out: ConfigDiffEntry[],
): void {
  if (isPlainObject(previous) && isPlainObject(next)) {
    const keys = [
      ...Object.keys(previous),
      ...Object.keys(next).filter((key) => !(key in previous)),
    ];
    for (const key of keys) {
      const childPath = prefix === '' ? key : `${prefix}.${key}`;
      const hasBefore = Object.prototype.hasOwnProperty.call(previous, key);
      const hasAfter = Object.prototype.hasOwnProperty.call(next, key);
      const before = previous[key];
      const after = next[key];
      if (!hasAfter) {
        out.push(makeEntry(childPath, 'removed', before, undefined, {
          hasBefore: true, hasAfter: false, sensitive: isSensitivePath(childPath),
        }));
        continue;
      }
      if (!hasBefore) {
        out.push(makeEntry(childPath, 'added', undefined, after, {
          hasBefore: false, hasAfter: true, sensitive: isSensitivePath(childPath),
        }));
        continue;
      }
      collect(before, after, childPath, out);
    }
    return;
  }

  if (Array.isArray(previous) && Array.isArray(next)) {
    if (deepEqual(previous, next)) return;
    if (previous.length !== next.length) {
      const entry: ConfigDiffEntry = {
        path: prefix,
        kind: 'array',
        beforeCount: previous.length,
        afterCount: next.length,
      };
      out.push(entry);
      return;
    }
    for (let index = 0; index < previous.length; index += 1) {
      collect(previous[index], next[index], `${prefix}[${index}]`, out);
    }
    return;
  }

  if (deepEqual(previous, next)) return;
  if (prefix === '') return;
  if (Array.isArray(previous) || Array.isArray(next)) {
    out.push({
      path: prefix,
      kind: 'array',
      beforeCount: Array.isArray(previous) ? previous.length : 0,
      afterCount: Array.isArray(next) ? next.length : 0,
    });
    return;
  }
  out.push(makeEntry(prefix, 'value', previous, next, {
    hasBefore: true, hasAfter: true, sensitive: isSensitivePath(prefix),
  }));
}

/** 字段级 diff；`changed` 超过 `maxEntries` 时截断并置 `truncated`。 */
export function diffDocuments(
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
  options: { maxEntries?: number } = {},
): ConfigDiff {
  const max = options.maxEntries ?? DIFF_MAX_ENTRIES;
  const entries: ConfigDiffEntry[] = [];
  collect(previous, next, '', entries);
  if (entries.length <= max) return { changed: entries, truncated: false };
  return { changed: entries.slice(0, max), truncated: true };
}

/** 单条 diff 的日志行（已脱敏；≤120 字符）。 */
export function formatDiffLine(entry: ConfigDiffEntry): string {
  const render = (value: unknown): string => {
    if (value === undefined) return '∅';
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text === undefined ? String(value) : text;
  };
  const before = entry.kind === 'array' ? `${entry.beforeCount ?? 0} 项` : render(entry.before);
  const after = entry.kind === 'array' ? `${entry.afterCount ?? 0} 项` : render(entry.after);
  const line = `${entry.path}: ${before} → ${after}`;
  return line.length <= LOG_LINE_MAX ? line : `${line.slice(0, LOG_LINE_MAX - 1)}…`;
}
