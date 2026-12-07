/**
 * T3 DPAPI 密钥存储（`src/settings/llm-secret-store.ts`）。
 *
 * 全部用例只写 `makeTempDir()`；非 Windows 平台不跑真实 DPAPI 往返（skip 并注明）。
 * fake spawn 断言三件事：**argv 不含明文**、**stdin 只经管道传明文**、失败不落盘、不留 tmp 残留。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  SECRET_FILE_NAME,
  SECRETS_DIR_NAME,
  SecretStoreError,
  createDpapiSecretStore,
  createMemorySecretStore,
} from '../src/settings/llm-secret-store.js';
import type { SpawnLike, SpawnedChild } from '../src/settings/llm-secret-store.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const PLAINTEXT = 'sk-test-canary-0123456789abcdef';
const BASE64_BLOB = Buffer.from(`dpapi:${PLAINTEXT}`, 'utf8').toString('base64');

interface FakeOutcome {
  stdout?: string;
  stderr?: string;
  code?: number | null;
  /** true = 永不 close（用于超时用例）。 */
  hang?: boolean;
}

interface FakeSpawn {
  spawn: SpawnLike;
  calls: Array<{ command: string; args: readonly string[]; stdin: string }>;
  kills: () => number;
}

/** 造一个 fake spawn：记录 argv/stdin，按 handler 的输出异步 close。 */
function makeFakeSpawn(handler: (stdin: string, args: readonly string[]) => FakeOutcome): FakeSpawn {
  const calls: Array<{ command: string; args: readonly string[]; stdin: string }> = [];
  let kills = 0;
  const spawn: SpawnLike = (command, args) => {
    const closeListeners: Array<(code: number | null) => void> = [];
    const errorListeners: Array<(error: Error) => void> = [];
    const stdoutListeners: Array<(chunk: string) => void> = [];
    const stderrListeners: Array<(chunk: string) => void> = [];
    const record = { command, args, stdin: '' };
    calls.push(record);
    const child: SpawnedChild = {
      stdin: {
        end: (data: string) => {
          record.stdin += data;
          queueMicrotask(() => {
            const outcome = handler(record.stdin, args);
            if (outcome.hang === true) return;
            if (outcome.stdout !== undefined) for (const listener of stdoutListeners) listener(outcome.stdout);
            if (outcome.stderr !== undefined) for (const listener of stderrListeners) listener(outcome.stderr);
            for (const listener of closeListeners) listener(outcome.code === undefined ? 0 : outcome.code);
          });
        },
      },
      stdout: { setEncoding: () => undefined, on: (_event, listener) => stdoutListeners.push(listener) },
      stderr: { setEncoding: () => undefined, on: (_event, listener) => stderrListeners.push(listener) },
      on: (event: string, listener: (...args: never[]) => void) => {
        if (event === 'close') closeListeners.push(listener as (code: number | null) => void);
        else if (event === 'error') errorListeners.push(listener as (error: Error) => void);
        return undefined;
      },
      kill: () => {
        kills += 1;
        return true;
      },
    };
    return child;
  };
  return { spawn, calls, kills: () => kills };
}

/** 参数化存储：默认 win32 + probe true + fake spawn。 */
function makeStore(
  dir: string,
  fake: FakeSpawn,
  overrides: Partial<Parameters<typeof createDpapiSecretStore>[0]> = {},
): ReturnType<typeof createDpapiSecretStore> {
  return createDpapiSecretStore({
    dataDir: dir,
    spawn: fake.spawn,
    platform: 'win32',
    probe: () => true,
    ...overrides,
  });
}

describe('SecretStore：可用性探测', () => {
  it('非 Windows：available=false 且不 spawn', () => {
    const dir = makeTempDir('secret-linux-');
    const fake = makeFakeSpawn(() => ({ stdout: BASE64_BLOB }));
    try {
      const store = makeStore(dir, fake, { platform: 'linux' });
      assert.equal(store.available(), false);
      assert.equal(fake.calls.length, 0);
      assert.equal(store.has(), false);
      assert.equal(store.path, path.join(dir, SECRETS_DIR_NAME, SECRET_FILE_NAME));
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('win32 但探测不到 powershell：available=false', () => {
    const dir = makeTempDir('secret-nops-');
    const fake = makeFakeSpawn(() => ({ stdout: BASE64_BLOB }));
    try {
      const store = makeStore(dir, fake, { probe: () => false });
      assert.equal(store.available(), false);
      assert.equal(fake.calls.length, 0);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('win32 + 探测成功：available=true，且只探测一次', () => {
    const dir = makeTempDir('secret-probe-');
    const fake = makeFakeSpawn(() => ({ stdout: BASE64_BLOB }));
    let probes = 0;
    try {
      const store = makeStore(dir, fake, {
        probe: () => {
          probes += 1;
          return true;
        },
      });
      assert.equal(store.available(), true);
      assert.equal(store.available(), true);
      assert.equal(probes, 1, '探测应缓存');
      assert.equal(fake.calls.length, 0, 'available() 不得 spawn');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('非 Windows 调 set → ENOTSUP，消息含 Windows/DPAPI 且不含明文', async () => {
    const dir = makeTempDir('secret-notsup-');
    const fake = makeFakeSpawn(() => ({ stdout: BASE64_BLOB }));
    try {
      const store = makeStore(dir, fake, { platform: 'linux' });
      await assert.rejects(
        () => store.set(PLAINTEXT),
        (err: unknown) => {
          assert.ok(err instanceof SecretStoreError);
          assert.equal(err.code, 'ENOTSUP');
          assert.match(err.message, /Windows/);
          assert.match(err.message, /DPAPI/);
          assert.equal(err.message.includes(PLAINTEXT), false, '错误消息不得含明文');
          return true;
        },
      );
      assert.equal(existsSync(path.join(dir, SECRETS_DIR_NAME)), false, '不得创建密钥目录');
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('SecretStore：写入', () => {
  it('set：argv 不含明文、stdin 收到明文、文件是 base64 单行', async () => {
    const dir = makeTempDir('secret-set-');
    const fake = makeFakeSpawn(() => ({ stdout: BASE64_BLOB }));
    try {
      const store = makeStore(dir, fake);
      await store.set(PLAINTEXT);
      assert.equal(fake.calls.length, 1);
      const call = fake.calls[0]!;
      assert.equal(call.command, 'powershell.exe');
      assert.equal(call.args.join(' ').includes(PLAINTEXT), false, '明文不得出现在 argv');
      assert.match(call.args.join(' '), /Add-Type -AssemblyName System\.Security/, '必须 Add-Type（实测裸用会 exit 1）');
      assert.equal(call.stdin, PLAINTEXT, '明文只经 stdin');
      const file = path.join(dir, SECRETS_DIR_NAME, SECRET_FILE_NAME);
      const text = readFileSync(file, 'utf8');
      assert.equal(text, `${BASE64_BLOB}\n`, '文件内容 = base64 + 换行');
      assert.equal(text.includes(PLAINTEXT), false, '文件不得含明文');
      assert.equal(store.has(), true);
      if (process.platform !== 'win32') {
        assert.equal(statSync(file).mode & 0o777, 0o600, 'POSIX 上应为 0600');
      }
      const leftovers = readdirSync(path.join(dir, SECRETS_DIR_NAME)).filter((name) => name.startsWith('.tmp-config-'));
      assert.deepEqual(leftovers, [], '不得残留临时文件');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('set：PowerShell exit 1 → EDPAPI，不写文件、无 tmp 残留、消息不含明文', async () => {
    const dir = makeTempDir('secret-exit1-');
    const fake = makeFakeSpawn((stdin) => ({
      code: 1,
      stderr: `ProtectedData failed (input=${stdin})`,
    }));
    try {
      const store = makeStore(dir, fake);
      await assert.rejects(
        () => store.set(PLAINTEXT),
        (err: unknown) => {
          assert.ok(err instanceof SecretStoreError);
          assert.equal(err.code, 'EDPAPI');
          assert.match(err.message, /exitCode=1/);
          assert.equal(err.message.includes(PLAINTEXT), false, 'stderr 回显必须被脱敏');
          return true;
        },
      );
      assert.equal(existsSync(path.join(dir, SECRETS_DIR_NAME, SECRET_FILE_NAME)), false);
      const secretsDir = path.join(dir, SECRETS_DIR_NAME);
      const leftovers = existsSync(secretsDir) ? readdirSync(secretsDir) : [];
      assert.deepEqual(leftovers, [], '失败不得留下任何文件');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('set：PowerShell 返回非 base64 → EDPAPI', async () => {
    const dir = makeTempDir('secret-badb64-');
    const fake = makeFakeSpawn(() => ({ stdout: 'not-base64!!' }));
    try {
      const store = makeStore(dir, fake);
      await assert.rejects(() => store.set(PLAINTEXT), /不是合法 base64/);
      assert.equal(existsSync(path.join(dir, SECRETS_DIR_NAME, SECRET_FILE_NAME)), false);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('set：超时 → EDPAPI（含 >N ms）且 kill 被调用', async () => {
    const dir = makeTempDir('secret-timeout-');
    const fake = makeFakeSpawn(() => ({ hang: true }));
    try {
      const store = makeStore(dir, fake, { timeoutMs: 10 });
      await assert.rejects(
        () => store.set(PLAINTEXT),
        (err: unknown) => {
          assert.ok(err instanceof SecretStoreError);
          assert.equal(err.code, 'EDPAPI');
          assert.match(err.message, /超时/);
          assert.match(err.message, />10ms/);
          return true;
        },
      );
      assert.equal(fake.kills(), 1, '超时必须 kill 子进程');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('set：空白密钥直接拒绝，不 spawn', async () => {
    const dir = makeTempDir('secret-blank-');
    const fake = makeFakeSpawn(() => ({ stdout: BASE64_BLOB }));
    try {
      const store = makeStore(dir, fake);
      await assert.rejects(() => store.set('   \r\n'), /空白/);
      assert.equal(fake.calls.length, 0);
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('SecretStore：读取与清除', () => {
  it('get：文件不存在 → undefined，不 spawn', async () => {
    const dir = makeTempDir('secret-getnone-');
    const fake = makeFakeSpawn(() => ({ stdout: PLAINTEXT }));
    try {
      const store = makeStore(dir, fake);
      assert.equal(await store.get(), undefined);
      assert.equal(fake.calls.length, 0);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('get：stdin 收到 base64（不含明文），返回明文', async () => {
    const dir = makeTempDir('secret-get-');
    const fake = makeFakeSpawn((stdin, args) => (
      // 解密调用：把 stdin 的密文还原成明文；加密调用：给出 base64 密文。
      args.join(' ').includes('Unprotect')
        ? { stdout: stdin === BASE64_BLOB ? PLAINTEXT : 'unexpected-ciphertext' }
        : { stdout: BASE64_BLOB }
    ));
    try {
      const store = makeStore(dir, fake);
      await store.set(PLAINTEXT);
      const value = await store.get();
      assert.equal(value, PLAINTEXT, '解密往返应还原明文');
      const decryptCall = fake.calls[fake.calls.length - 1]!;
      assert.equal(decryptCall.stdin, BASE64_BLOB, '解密 stdin 是密文');
      assert.equal(decryptCall.args.join(' ').includes(PLAINTEXT), false);
      assert.match(decryptCall.args.join(' '), /Unprotect/);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('get：解密失败（exit 1）→ EDPAPI，且不删文件', async () => {
    const dir = makeTempDir('secret-getfail-');
    const fake = makeFakeSpawn((_stdin, args) => (
      args.join(' ').includes('Unprotect') ? { code: 1, stderr: 'boom' } : { stdout: BASE64_BLOB }
    ));
    try {
      const store = makeStore(dir, fake);
      await store.set(PLAINTEXT);
      const file = path.join(dir, SECRETS_DIR_NAME, SECRET_FILE_NAME);
      await assert.rejects(
        () => store.get(),
        (err: unknown) => {
          assert.ok(err instanceof SecretStoreError);
          assert.equal(err.code, 'EDPAPI');
          assert.match(err.message, /重新保存密钥/);
          return true;
        },
      );
      assert.equal(existsSync(file), true, '解密失败必须保留文件作为证据');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('has：空文件 false、有内容 true', () => {
    const dir = makeTempDir('secret-has-');
    const fake = makeFakeSpawn(() => ({ stdout: BASE64_BLOB }));
    try {
      const store = makeStore(dir, fake);
      const secretsDir = path.join(dir, SECRETS_DIR_NAME);
      const file = path.join(secretsDir, SECRET_FILE_NAME);
      assert.equal(store.has(), false);
      makeDir(secretsDir);
      writeFileSync(file, '');
      assert.equal(store.has(), false, '0 字节视为未配置');
      writeFileSync(file, `${BASE64_BLOB}\n`);
      assert.equal(store.has(), true);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('clear：删文件；重复 clear 不抛', async () => {
    const dir = makeTempDir('secret-clear-');
    const fake = makeFakeSpawn(() => ({ stdout: BASE64_BLOB }));
    try {
      const store = makeStore(dir, fake);
      await store.set(PLAINTEXT);
      const file = path.join(dir, SECRETS_DIR_NAME, SECRET_FILE_NAME);
      assert.equal(existsSync(file), true);
      await store.clear();
      assert.equal(existsSync(file), false);
      await store.clear();
      assert.equal(store.has(), false);
    } finally {
      cleanupTempDir(dir);
    }
  });
});

describe('SecretStore：路径守卫与内存替身', () => {
  it('file 在 dataDir 之外 → 构造即抛，消息只给路径', () => {
    const dir = makeTempDir('secret-guard-');
    const fake = makeFakeSpawn(() => ({ stdout: BASE64_BLOB }));
    try {
      const outside = path.join(dir, '..', 'llm.bin');
      assert.throws(
        () => createDpapiSecretStore({ dataDir: dir, file: outside, spawn: fake.spawn, platform: 'win32' }),
        (err: unknown) => {
          assert.ok(err instanceof SecretStoreError);
          assert.equal(err.message.includes(PLAINTEXT), false);
          assert.match(err.message, /必须位于数据目录之下/);
          return true;
        },
      );
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('内存替身：available 恒 true、trim、空值拒绝、clear 后 undefined', async () => {
    const store = createMemorySecretStore();
    assert.equal(store.available(), true);
    assert.equal(store.has(), false);
    await store.set(`  ${PLAINTEXT}  `);
    assert.equal(store.has(), true);
    assert.equal(await store.get(), PLAINTEXT);
    await assert.rejects(() => store.set('  '), /空白/);
    await store.clear();
    assert.equal(await store.get(), undefined);
    assert.equal(store.available(), true, '内存替身不受平台限制');
  });
});

describe('SecretStore：真实 DPAPI（仅 Windows）', () => {
  it('Windows 真实加密/解密往返；文件是单行 base64 且不含明文', async (t) => {
    if (process.platform !== 'win32') {
      t.skip('非 Windows：本机没有 DPAPI（CI 也不跑，spec §4.2）');
      return;
    }
    const realKey = 'sk-real-dpapi-roundtrip-do-not-log-7c31';
    const dir = makeTempDir('secret-real-');
    try {
      // 真实 spawn + 真实 probe（不注入任何替身）。
      const store = createDpapiSecretStore({ dataDir: dir });
      if (!store.available()) {
        t.skip('本机 PowerShell/DPAPI 不可用（组策略或受约束语言模式）');
        return;
      }
      await store.set(realKey);
      const file = path.join(dir, SECRETS_DIR_NAME, SECRET_FILE_NAME);
      const raw = readFileSync(file, 'utf8');
      assert.match(raw, /^[A-Za-z0-9+/]+={0,2}\r?\n$/, `文件必须是单行 base64，实际: ${raw.slice(0, 24)}…`);
      assert.equal(raw.includes(realKey), false, '文件不得含明文');
      assert.equal(await store.get(), realKey, '真实 DPAPI 往返必须还原明文');
      await store.clear();
      assert.equal(store.has(), false);
      assert.equal(await store.get(), undefined);
    } finally {
      cleanupTempDir(dir);
    }
  });
});

/** 建目录（测试只用手头路径）。 */
function makeDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}
