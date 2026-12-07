/**
 * T3 独立测试复核：`SecretStore` 的失败面（M-4/T-6 缺口补齐）。
 *
 * 开发侧已覆盖 exitCode≠0 / 非 base64 / 超时 / 空白 / 路径守卫；本文件补：
 * - spawn 的 `'error'` 事件（进程启动后失败）；
 * - `stdin.end` 同步抛错；
 * - 原子写失败（open 抛 EACCES）→ EWRITE，且不留半成品/明文。
 *
 * 全部只写 `makeTempDir()`；fake spawn，不触碰真实 PowerShell。
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  SECRETS_DIR_NAME,
  SecretStoreError,
  createDpapiSecretStore,
} from '../src/settings/llm-secret-store.js';
import type { SpawnLike, SpawnedChild } from '../src/settings/llm-secret-store.js';
import { nodeFileOps } from '../src/settings/config-store.js';
import type { FileOps } from '../src/settings/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const PLAINTEXT = 'sk-gap-canary-2468ace0';
const BLOB = Buffer.from(`dpapi:${PLAINTEXT}`, 'utf8').toString('base64');

interface FakeSpawn {
  spawn: SpawnLike;
  calls: Array<{ command: string; args: readonly string[]; stdin: string }>;
}

/** 可注入 stdin 行为与事件的可控 fake spawn。 */
function makeFakeSpawn(options: {
  stdout?: string;
  /** `'error'` = 触发 error 事件；`'throw-stdin'` = stdin.end 同步抛错。 */
  mode?: 'ok' | 'error' | 'throw-stdin';
  /** throw-stdin 模式的错误文本；缺省回显 stdin（用于单独复现未脱敏缺口）。 */
  throwText?: string;
} = {}): FakeSpawn {
  const calls: Array<{ command: string; args: readonly string[]; stdin: string }> = [];
  const spawn: SpawnLike = (command, args) => {
    const record = { command, args, stdin: '' };
    calls.push(record);
    const errorListeners: Array<(error: Error) => void> = [];
    const closeListeners: Array<(code: number | null) => void> = [];
    const child: SpawnedChild = {
      stdin: {
        end: (data: string) => {
          if (options.mode === 'throw-stdin') throw new Error(options.throwText ?? `EPIPE writing ${data}`);
          record.stdin += data;
          queueMicrotask(() => {
            if (options.mode === 'error') {
              for (const listener of errorListeners) listener(new Error('spawn ENOENT'));
              return;
            }
            for (const listener of closeListeners) listener(0);
          });
        },
      },
      stdout: {
        setEncoding: () => undefined,
        on: (_event, listener) => {
          queueMicrotask(() => listener(options.stdout ?? ''));
        },
      },
      stderr: { setEncoding: () => undefined, on: () => undefined },
      on: (event: string, listener: (...args: never[]) => void) => {
        if (event === 'error') errorListeners.push(listener as (error: Error) => void);
        else if (event === 'close') closeListeners.push(listener as (code: number | null) => void);
        return undefined;
      },
      kill: () => true,
    };
    return child;
  };
  return { spawn, calls };
}

function makeStore(
  dir: string,
  fake: FakeSpawn,
  overrides: Partial<Parameters<typeof createDpapiSecretStore>[0]> = {},
) {
  return createDpapiSecretStore({
    dataDir: dir,
    spawn: fake.spawn,
    platform: 'win32',
    probe: () => true,
    ...overrides,
  });
}

describe('SecretStore 失败面（独立）', () => {
  it("spawn 触发 'error' 事件 → EDPAPI，不写文件，消息不含明文", async () => {
    const dir = makeTempDir('t3v-secret-error-');
    const fake = makeFakeSpawn({ mode: 'error' });
    try {
      const store = makeStore(dir, fake);
      await assert.rejects(
        () => store.set(PLAINTEXT),
        (err: unknown) => {
          assert.ok(err instanceof SecretStoreError);
          assert.equal(err.code, 'EDPAPI');
          assert.equal(String(err).includes(PLAINTEXT), false, '错误不得含明文');
          return true;
        },
      );
      assert.equal(existsSync(path.join(dir, SECRETS_DIR_NAME)), false, '失败不得创建密钥目录');
      assert.equal(fake.calls.length, 1);
      assert.equal(fake.calls[0]?.stdin, PLAINTEXT, '明文只经 stdin');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('stdin.end 同步抛错 → EDPAPI，不写文件', async () => {
    const dir = makeTempDir('t3v-secret-stdin-');
    const fake = makeFakeSpawn({ mode: 'throw-stdin', throwText: 'EPIPE: broken pipe' });
    try {
      const store = makeStore(dir, fake);
      await assert.rejects(
        () => store.set(PLAINTEXT),
        (err: unknown) => {
          assert.equal((err as SecretStoreError).code, 'EDPAPI');
          assert.equal(String(err).includes(PLAINTEXT), false);
          return true;
        },
      );
      assert.equal(existsSync(path.join(dir, SECRETS_DIR_NAME)), false);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('stdin 失败且底层错误回显 chunk → 错误消息脱敏为 ***（S7，审查 N-1 回归）', async () => {
    // 真实 spawn 的 EPIPE/ERR_STREAM_WRITE_AFTER_END 可能回显写入内容；明文 key 绝不可进错误。
    const dir = makeTempDir('t3v-secret-stdin-echo-');
    const fake = makeFakeSpawn({ mode: 'throw-stdin', throwText: `EPIPE writing ${PLAINTEXT}` });
    try {
      const store = makeStore(dir, fake);
      await assert.rejects(
        () => store.set(PLAINTEXT),
        (err: unknown) => {
          assert.equal((err as SecretStoreError).code, 'EDPAPI');
          assert.equal(String(err).includes(PLAINTEXT), false, `错误不得含明文: ${String(err)}`);
          assert.match(String(err), /\*\*\*/, '明文应被替换为 ***');
          return true;
        },
      );
      assert.equal(existsSync(path.join(dir, SECRETS_DIR_NAME)), false);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('原子写 open 抛 EACCES → EWRITE，secrets 目录无半成品/无明文', async () => {
    const dir = makeTempDir('t3v-secret-write-');
    const fake = makeFakeSpawn({ stdout: BLOB });
    const failingFs: FileOps = {
      ...nodeFileOps,
      open: (): number => {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      },
    };
    try {
      const store = makeStore(dir, fake, { fs: failingFs });
      await assert.rejects(
        () => store.set(PLAINTEXT),
        (err: unknown) => {
          assert.equal((err as SecretStoreError).code, 'EWRITE');
          assert.equal(String(err).includes(PLAINTEXT), false, '错误不得含明文');
          return true;
        },
      );
      const secretsDir = path.join(dir, SECRETS_DIR_NAME);
      if (existsSync(secretsDir)) {
        assert.deepEqual(readdirSync(secretsDir), [], '失败后不得留下任何文件（含 tmp）');
      }
      assert.equal(store.has(), false, '失败后 has() 必须为 false');
    } finally {
      cleanupTempDir(dir);
    }
  });
});
