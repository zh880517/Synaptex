/**
 * LLM API key 的安全存储（spec §4.2，决策 D3）。
 *
 * 生产实现 = Windows DPAPI（`System.Security.Cryptography.ProtectedData`，CurrentUser 作用域）：
 * 密文写 `<dataDir>/secrets/llm.bin`，内容是**单行 base64**（DPAPI blob）。Node 没有原生 DPAPI，
 * 因此经 `powershell.exe -NoProfile -NonInteractive -Command <常量脚本>` 子进程完成加解密；
 * **明文只经 stdin**，绝不进 argv / 文件名 / 环境变量 / 日志 / 错误。
 *
 * 已实测的本机约束（`node_modules` 与系统命令取证见 `.tmp/m2/reports/t3-plan.md` §1.3）：
 * - PowerShell 5.1 裸用 `[System.Security.Cryptography.ProtectedData]` 会"type not found"（exit 1）
 *   → 脚本**必须**以 `Add-Type -AssemblyName System.Security` 开头；
 * - 明文必须 `TrimEnd([char]13,[char]10)`（否则 `\r\n` 会拼进 key，导致 401）；
 * - stdout 必须 `[Console]::Out.Write`（`Write-Output` 多一个换行）。
 *
 * 不可用时（非 Windows / 无 PowerShell）：`available()` 恒 false，`set()` 返回明确错误，
 * **没有明文 fallback、不静默忽略**（E10）。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { isStrictlyInside, nodeFileOps, sweepStaleTempFiles, systemTimers, writeConfigAtomic } from './config-store.js';
import { redactLlmDetail } from './llm-test.js';
import type { FileOps, TimerApi } from './types.js';

/** 密钥存储目录名（`<dataDir>/secrets`）。 */
export const SECRETS_DIR_NAME = 'secrets';
/** 密钥文件名（`<dataDir>/secrets/llm.bin`）。 */
export const SECRET_FILE_NAME = 'llm.bin';
/** 单次 PowerShell 调用超时。 */
export const DPAPI_TIMEOUT_MS = 15_000;
/** stderr 保留长度（先脱敏再截断）。 */
const STDERR_KEEP = 120;
/** stdout 上限（防失控输出）。 */
const STDOUT_LIMIT = 1024 * 1024;

export type SecretStoreErrorCode = 'ENOTSUP' | 'EDPAPI' | 'EWRITE';

/** 密钥存储错误：文案**禁止**包含明文/密文/脚本参数，只允许 exitCode 与已脱敏的 stderr。 */
export class SecretStoreError extends Error {
  readonly code: SecretStoreErrorCode;

  constructor(message: string, options: { code: SecretStoreErrorCode; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SecretStoreError';
    this.code = options.code;
  }
}

export interface SecretStore {
  /** 本机是否具备安全存储能力（同步探测，不 spawn）。 */
  available(): boolean;
  has(): boolean;
  get(): Promise<string | undefined>;
  set(value: string): Promise<void>;
  clear(): Promise<void>;
}

/** 最小的子进程结构（只为可注入：测试用 fake 断言 argv 不含明文、stdin 有明文）。 */
export interface SpawnedChild {
  stdin: { end(data: string): void } | null;
  stdout: { setEncoding?(encoding: BufferEncoding): unknown; on(event: 'data', listener: (chunk: string) => void): unknown } | null;
  stderr: { setEncoding?(encoding: BufferEncoding): unknown; on(event: 'data', listener: (chunk: string) => void): unknown } | null;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  kill?(): boolean | undefined;
}

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: { stdio: ['pipe', 'pipe', 'pipe']; windowsHide: boolean },
) => SpawnedChild;

export interface DpapiSecretStoreOptions {
  /** 密钥文件 = `<dataDir>/secrets/llm.bin`；构造函数断言严格位于 dataDir 之下。 */
  dataDir: string;
  /** 覆盖文件路径（必须仍严格位于 dataDir 之下）；测试用。 */
  file?: string;
  /** 缺省 `child_process.spawn`。 */
  spawn?: SpawnLike;
  /** 缺省 `process.platform`；非 `win32` → `available()` 恒 false。 */
  platform?: NodeJS.Platform;
  /** 缺省检查 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` 是否存在。 */
  probe?: () => boolean;
  fs?: FileOps;
  timers?: TimerApi;
  timeoutMs?: number;
  log?: (line: string) => void;
}

/** 本实现支持的返回形态：`SecretStore` + 实际文件路径（诊断/测试用，不含内容）。 */
export type DpapiSecretStore = SecretStore & { readonly path: string };

const POWERSHELL = 'powershell.exe';
/** 加密：stdin 明文 → stdout base64 密文。 */
const ENCRYPT_SCRIPT = [
  'Add-Type -AssemblyName System.Security;',
  '$s=[Console]::In.ReadToEnd().TrimEnd([char]13,[char]10);',
  '$b=[Text.Encoding]::UTF8.GetBytes($s);',
  '$e=[Security.Cryptography.ProtectedData]::Protect($b,$null,',
  '[Security.Cryptography.DataProtectionScope]::CurrentUser);',
  '[Console]::Out.Write([Convert]::ToBase64String($e))',
].join('');
/** 解密：stdin base64 密文 → stdout 明文。 */
const DECRYPT_SCRIPT = [
  'Add-Type -AssemblyName System.Security;',
  '$c=[Console]::In.ReadToEnd().Trim();',
  '$b=[Convert]::FromBase64String($c);',
  '$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,',
  '[Security.Cryptography.DataProtectionScope]::CurrentUser);',
  '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($p))',
].join('');
/** 探测：Add-Type 成功即视为 DPAPI 可用。 */
const PROBE_SCRIPT = [
  'Add-Type -AssemblyName System.Security;',
  '[Console]::Out.Write([System.Security.Cryptography.ProtectedData].FullName)',
].join('');

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 合法 base64（非空、只含 base64 字符、长度为 4 的倍数）。 */
function isBase64(text: string): boolean {
  return text.length > 0 && text.length % 4 === 0 && BASE64.test(text);
}

/** 默认探测：PowerShell 5.1 的可执行文件是否存在（不做 spawnSync，避免可用性检查阻塞）。 */
function defaultProbe(): boolean {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  return existsSync(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
}

const defaultSpawn: SpawnLike = (command, args, options) =>
  spawn(command, [...args], options) as unknown as SpawnedChild;

const notSupported = (): SecretStoreError => new SecretStoreError(
  '当前系统不支持安全密钥存储（需要 Windows + PowerShell 5.1 的 DPAPI）。未保存密钥，配置未改动；'
    + '可改用环境变量方式（设置 apiKeyEnv 并自行导出该变量）。',
  { code: 'ENOTSUP' },
);

/**
 * 创建 DPAPI 密钥存储。构造函数只做路径断言（不建目录、不 spawn、不读文件）。
 * `set/get/clear` 的失败语义见各分支注释；任何失败都**不写明文**、不留临时文件。
 */
export function createDpapiSecretStore(options: DpapiSecretStoreOptions): DpapiSecretStore {
  const dataDir = path.resolve(options.dataDir);
  const file = path.resolve(
    options.file ?? path.join(dataDir, SECRETS_DIR_NAME, SECRET_FILE_NAME),
  );
  if (!isStrictlyInside(dataDir, file)) {
    throw new SecretStoreError(
      `密钥文件必须位于数据目录之下：file=${file}，dataDir=${dataDir}`,
      { code: 'EWRITE' },
    );
  }
  const ops = options.fs ?? nodeFileOps;
  const timers = options.timers ?? systemTimers;
  const spawnImpl = options.spawn ?? defaultSpawn;
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? defaultProbe;
  const timeoutMs = options.timeoutMs ?? DPAPI_TIMEOUT_MS;
  const log = options.log ?? (() => undefined);
  let cachedProbe: boolean | undefined;

  /** 可用性：非 Windows 直接 false（不 spawn）；否则只探测一次并缓存。 */
  const available = (): boolean => {
    if (platform !== 'win32') return false;
    if (cachedProbe === undefined) cachedProbe = probe();
    return cachedProbe;
  };

  /**
   * 跑一次 PowerShell：明文只经 stdin。
   * 失败判定 = `exitCode !== 0` 或超时或 spawn 错误；错误信息只含 exitCode + 已脱敏 stderr 前 120 字符。
   */
  const run = (script: string, stdinText: string): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const args = ['-NoProfile', '-NonInteractive', '-Command', script];
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      // 先声明后赋值：fake spawn 可能在注册监听器期间同步触发 'close'（TDZ 会炸）。
      let timer: { cancel(): void } | undefined;

      const finish = (settle: () => void): void => {
        if (settled) return;
        settled = true;
        timer?.cancel();
        settle();
      };

      let child: SpawnedChild;
      try {
        child = spawnImpl(POWERSHELL, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (err) {
        reject(new SecretStoreError(
          `DPAPI 调用失败：无法启动 PowerShell。原因：${messageOf(err)}。`,
          { code: 'EDPAPI', cause: err },
        ));
        return;
      }

      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < STDOUT_LIMIT) stdout += chunk;
      });
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < STDERR_KEEP) stderr += chunk;
      });
      child.on('error', (err: Error) => {
        finish(() => reject(new SecretStoreError(
          `DPAPI 调用失败：PowerShell 进程错误。原因：${redactLlmDetail(messageOf(err), stdinText)}。`,
          { code: 'EDPAPI', cause: err },
        )));
      });
      child.on('close', (code: number | null) => {
        finish(() => {
          if (timedOut) {
            reject(new SecretStoreError(
              `DPAPI 调用超时（>${timeoutMs}ms）。未保存密钥，配置未改动。`,
              { code: 'EDPAPI' },
            ));
            return;
          }
          if (code !== 0) {
            const detail = redactLlmDetail(stderr.slice(0, STDERR_KEEP).trim(), stdinText);
            reject(new SecretStoreError(
              `DPAPI 调用失败（exitCode=${code ?? 'null'}）${detail === '' ? '' : `：${detail}`}。`
                + '配置未改动；请检查 Windows 策略是否允许 PowerShell 调用 System.Security。',
              { code: 'EDPAPI' },
            ));
            return;
          }
          resolve(stdout);
        });
      });

      timer = timers.setTimer(() => {
        timedOut = true;
        try {
          child.kill?.();
        } catch {
          // 进程可能已退出；超时结论由下面的 finish 给出（不依赖 close 事件）。
        }
        // 超时立即结算：子进程可能已被 kill 但不再发 close（或 kill 无效），不能无限等。
        finish(() => reject(new SecretStoreError(
          `DPAPI 调用超时（>${timeoutMs}ms）。未保存密钥，配置未改动。`,
          { code: 'EDPAPI' },
        )));
      }, timeoutMs);
      if (settled) timer.cancel();

      try {
        child.stdin?.end(stdinText);
      } catch (err) {
        // S7：底层错误可能回显写入的 chunk（= 明文 key），必须脱敏后再进 message。
        finish(() => reject(new SecretStoreError(
          `DPAPI 调用失败：无法写入 stdin。原因：${redactLlmDetail(messageOf(err), stdinText)}。`,
          { code: 'EDPAPI', cause: err },
        )));
      }
    });

  const has = (): boolean => {
    if (!available()) return false;
    try {
      if (!ops.exists(file)) return false;
      return ops.stat(file).size > 0;
    } catch {
      return false;
    }
  };

  return {
    path: file,
    available,
    has,
    async get(): Promise<string | undefined> {
      if (!available()) throw notSupported();
      if (!has()) return undefined;
      let stored: string;
      try {
        stored = ops.readText(file).trim();
      } catch (err) {
        throw new SecretStoreError(
          `无法读取已保存的密钥文件（${path.basename(file)}）。原因：${messageOf(err)}。`,
          { code: 'EWRITE', cause: err },
        );
      }
      if (stored === '') return undefined;
      if (!isBase64(stored)) {
        throw new SecretStoreError(
          '无法解密已保存的密钥：文件内容不是合法 base64。请在管理页重新保存密钥（配置未改动）。',
          { code: 'EDPAPI' },
        );
      }
      let plain: string;
      try {
        plain = (await run(DECRYPT_SCRIPT, stored)).replace(/\r\n$/, '');
      } catch (err) {
        // 不删文件（保留证据），由调用方决定降级为 keySource='none'。
        throw new SecretStoreError(
          '无法解密已保存的密钥（可能由其它 Windows 用户保存，或文件被替换）。'
            + '请在管理页重新保存密钥；配置未改动。'
            + (err instanceof SecretStoreError && err.code === 'EDPAPI' ? `（${err.message}）` : ''),
          { code: 'EDPAPI', cause: err },
        );
      }
      const trimmed = plain.trim();
      return trimmed === '' ? undefined : trimmed;
    },
    async set(value: string): Promise<void> {
      if (!available()) throw notSupported();
      const plain = value.trim();
      if (plain === '') {
        throw new SecretStoreError('未保存密钥：密钥为空白字符串（配置未改动）。', { code: 'EWRITE' });
      }
      const encrypted = (await run(ENCRYPT_SCRIPT, plain)).trim();
      if (!isBase64(encrypted)) {
        throw new SecretStoreError(
          '未保存密钥：DPAPI 返回的内容不是合法 base64（配置未改动）。',
          { code: 'EDPAPI' },
        );
      }
      try {
        // 复用配置的原子写（同目录 tmp + fsync + rename，tmp 与目标文件 0o600）。
        writeConfigAtomic(file, `${encrypted}\n`, { fs: ops, timers });
        sweepStaleTempFiles(file, { fs: ops });
      } catch (err) {
        throw new SecretStoreError(
          `未保存密钥：无法写入密钥文件（${path.basename(file)}）。原因：${messageOf(err)}。配置未改动。`,
          { code: 'EWRITE', cause: err },
        );
      }
      log('[settings] 密钥已保存（source=dpapi）');
    },
    async clear(): Promise<void> {
      if (!available()) throw notSupported();
      if (!ops.exists(file)) return;
      try {
        ops.unlink(file);
      } catch (err) {
        throw new SecretStoreError(
          `无法删除密钥文件（${path.basename(file)}）。原因：${messageOf(err)}。`,
          { code: 'EWRITE', cause: err },
        );
      }
      log('[settings] 密钥已清除（source=dpapi）');
    },
  };
}

/**
 * 内存替身（测试 / 无平台替身）：`available()` 恒 true，绝不落盘。
 * 语义与 DPAPI 实现一致（trim、空值拒绝、`get()` 在无值时为 undefined）。
 */
export function createMemorySecretStore(initial?: string): SecretStore {
  let value = initial?.trim() ? initial.trim() : undefined;
  return {
    available: () => true,
    has: () => value !== undefined,
    get: async () => value,
    set: async (next: string) => {
      const plain = next.trim();
      if (plain === '') {
        throw new SecretStoreError('未保存密钥：密钥为空白字符串（配置未改动）。', { code: 'EWRITE' });
      }
      value = plain;
    },
    clear: async () => {
      value = undefined;
    },
  };
}
