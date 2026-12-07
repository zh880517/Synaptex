/**
 * patch → 合并文档 → 完整校验；明文密钥守卫；快照组装。
 *
 * 单一校验入口：本文件的 `validateDocument` 只转调 `../config.ts` 的 `parseConfig`，
 * 因此「能读」与「能存」永远是同一套规则（不存在第二套校验）。
 */
import { defaultConfig, parseConfig } from '../config.js';
import { readConfigDocument } from './config-store.js';
import { SettingsError, fieldMessage, toSettingsError } from './errors.js';
import { SETTINGS_SECTIONS } from './types.js';
import type { FileOps, FieldError, SettingsPatch, SettingsSnapshot } from './types.js';
import type { AppConfig } from '../types.js';

/** 密钥槽位键名：写路径命中即拒绝（合法鉴权头 `memoryTools[*].headers/env` 不在此列）。 */
const SECRET_KEY = /^(?:api[-_]?key|apikey|key|secret|token|password|passwd|credential|authorization)$/i;

/** 合法的「可能含密钥」容器：`memoryTools[<n>].headers` / `.env` 整棵子树不拦。 */
const SECRET_CONTAINER = /^memoryTools\[\d+\]\.(?:headers|env)$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON 值深拷贝（配置只含 JSON 值；不修改入参）。 */
function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneJson(item)) as unknown as T;
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = cloneJson(item);
    return out as unknown as T;
  }
  return value;
}

/**
 * 深合并：对象递归（嵌套 `null` 删键）、数组整体替换、`null` 删顶层键。
 * 未知段名 → `EINVALID`（防止拼错键永久滞留 config.json）；返回新对象，不修改入参。
 */
export function mergeDocument(
  current: Readonly<Record<string, unknown>>,
  sections: SettingsPatch['sections'],
): Record<string, unknown> {
  const next = cloneJson({ ...current });
  for (const [name, value] of Object.entries(sections ?? {})) {
    if (!(SETTINGS_SECTIONS as readonly string[]).includes(name)) {
      throw new SettingsError(`配置保存失败：未知配置段 ${name}。请只提交已支持的配置段。`, {
        code: 'EINVALID',
        fields: [{ path: name, message: `未知配置段：${name}` }],
      });
    }
    if (value === undefined) continue;
    if (value === null) {
      delete next[name];
      continue;
    }
    next[name] = mergeValue(next[name], value);
  }
  return next;
}

function mergeValue(current: unknown, patch: unknown): unknown {
  if (Array.isArray(patch)) return cloneJson(patch);
  if (!isPlainObject(patch)) return patch;
  const base: Record<string, unknown> = isPlainObject(current) ? cloneJson(current) : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) {
      delete base[key];
      continue;
    }
    base[key] = mergeValue(base[key], value);
  }
  return base;
}

/**
 * 写路径的明文密钥守卫：返回首个命中路径（如 `llm.apiKey`），未命中返回 undefined。
 * 只拦「密钥槽位」；`memoryTools[*].headers/env` 是合法鉴权能力，不拦（diff 仍脱敏）。
 */
export function findSecretFields(raw: Readonly<Record<string, unknown>>): string | undefined {
  const walk = (value: unknown, prefix: string): string | undefined => {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const hit = walk(value[index], `${prefix}[${index}]`);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }
    if (!isPlainObject(value)) return undefined;
    for (const [key, item] of Object.entries(value)) {
      const childPath = prefix === '' ? key : `${prefix}.${key}`;
      if (SECRET_CONTAINER.test(childPath)) continue;
      if (SECRET_KEY.test(key)) {
        const present = typeof item === 'string' ? item.trim() !== '' : item !== undefined && item !== null;
        if (present) return childPath;
      }
      const hit = walk(item, childPath);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };
  return walk(raw, '');
}

/** 完整校验（= `parseConfig`）；失败归一成 `SettingsError('EINVALID')`（含 fields）。 */
export function validateDocument(raw: unknown): AppConfig {
  try {
    return parseConfig(raw);
  } catch (err) {
    throw toSettingsError(err);
  }
}

/** 校验并返回字段错误（不抛）：给 `snapshot().invalid` 用。 */
export function collectFieldErrors(raw: unknown): FieldError[] {
  try {
    validateDocument(raw);
    return [];
  } catch (err) {
    return [...toSettingsError(err).fields];
  }
}

/**
 * 读磁盘快照（只读、不建目录）：文件不存在时 `config = initialConfig ?? defaultConfig()`；
 * 文档非法时 `config = undefined` 且 `invalid` 给出字段级原因，**不抛**（HTTP 视图要能展示坏文件）。
 */
export function readConfigSnapshot(
  file: string,
  options: { fs?: FileOps; initialConfig?: AppConfig } = {},
): SettingsSnapshot {
  const document = readConfigDocument(file, options);
  const { parseError, ...base } = document;
  if (!base.exists) {
    return {
      ...base,
      config: options.initialConfig ?? defaultConfig(),
      invalid: [],
      source: 'initial',
    };
  }
  if (parseError !== undefined) {
    return {
      ...base,
      config: undefined,
      invalid: [{ path: '', message: parseError }],
      source: 'file',
    };
  }
  try {
    return { ...base, config: validateDocument(base.raw), invalid: [], source: 'file' };
  } catch (err) {
    const error = toSettingsError(err);
    const invalid = error.fields.length > 0 ? error.fields : [fieldMessage({ message: error.message })];
    return { ...base, config: undefined, invalid, source: 'file' };
  }
}
