/**
 * R-48 补充形态（T9-F 独立测试，只增不删）：开发用例（`tests/service-corrupt-index.test.ts` C1–C9）之外
 * 两条**可观察但此前无锁**的行为。
 *
 * E1 —— 第二种「不可读」形态：`<dataDir>/index.db` 是**目录**（SQLite `SQLITE_CANTOPEN`，错误文案与
 *       「非 SQLite 文件」的 `NOTADB` 不同）。R-48 的兜底必须与错误分类无关，否则换个损坏形态就退回
 *       启动 `ESTART` / 请求崩溃。
 * E2 —— 坏文件**在重建尝试之后**仍逐字未变：C1 只断言启动后内容未变、C7 只断言重建失败后文件仍存在，
 *       两者都没锁「重建失败不得把用户那份坏库替换成空库/截断文件」。这类改写对用户是数据损失。
 *
 * 安全边界：只写 `makeTempDir()` 的 `<repo>/.tmp/tests/**`；gateway/answer 用替身（不触网、不 boot DSH）；
 * 不写用户目录、不启动额外宿主。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultConfig } from '../src/config.js';
import { createMemorySecretStore } from '../src/settings/llm-secret-store.js';
import { startService } from '../src/service/index.js';
import type { ServiceHandle } from '../src/service/index.js';
import type { AppConfig, GatewayRunner, SearchResponse } from '../src/types.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';

const KEY_ENV = 'SYNAPTEX_T9_CORRUPT_MODES_KEY';
/** 降级日志里的一次性标记（与实现文案一致；多打一条即视为失败）。 */
const UNREADABLE_MARK = '索引库不可读';
/** 与开发用例不同的损坏内容（含二进制噪声，仍不是 SQLite）。 */
const CORRUPT_BYTES = Buffer.concat([
  Buffer.from('T9-F independent: this is not a sqlite database file\n'),
  Buffer.from([0x00, 0xff, 0x10, 0x7f, 0x00, 0x01]),
]);

function makeConfig(): AppConfig {
  const base = defaultConfig();
  const llm = base.llm;
  assert.ok(llm, 'defaultConfig 必须带 llm 段');
  return { ...base, llm: { ...llm, apiKeyEnv: KEY_ENV } };
}

interface Started {
  service: ServiceHandle;
  dir: string;
  url: string;
  errors: string[];
  info: string[];
}

async function startAt(dir: string): Promise<Started> {
  const errors: string[] = [];
  const info: string[] = [];
  const service = await startService({
    config: makeConfig(),
    dataDir: dir,
    port: 0,
    secretStore: createMemorySecretStore('sk-t9-corrupt-modes'),
    createGateway: (): GatewayRunner => ({
      async search(query: string): Promise<SearchResponse> {
        return { query, results: [], latencyMs: 1, degraded: false };
      },
    }),
    createMemoryTools: () => [],
    log: null,
    info: (line: string) => {
      info.push(line);
    },
    error: (line: string) => {
      errors.push(line);
    },
  });
  return { service, dir, url: `http://127.0.0.1:${service.port}`, errors, info };
}

async function stop(started: Started): Promise<void> {
  try {
    await started.service.close();
  } finally {
    delete process.env[KEY_ENV];
    cleanupTempDir(started.dir);
  }
}

function jsonHeaders(): Record<string, string> {
  return { 'content-type': 'application/json', 'x-synaptex-request': '1' };
}

async function getJson(baseUrl: string, pathname: string): Promise<{ status: number; text: string; body: any }> {
  const res = await fetch(`${baseUrl}${pathname}`);
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}

async function postJson(
  baseUrl: string,
  pathname: string,
  payload: unknown,
): Promise<{ status: number; text: string; body: any }> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function unreadableLogs(started: Started): string[] {
  return started.errors.filter((line) => line.includes(UNREADABLE_MARK));
}

describe('R-48 补充形态：不可读 index.db 的另一种错误分类 + 坏文件不被重建改写', () => {
  it('E1 index.db 是目录（SQLITE_CANTOPEN）→ 同样降级：启动成功、日志 1 条、空状态、重建 500 EINDEX', async () => {
    const dir = makeTempDir('t9-corrupt-modes-dir-');
    const dbPath = path.join(dir, 'index.db');
    mkdirSync(dbPath, { recursive: true });
    const started = await startAt(dir);
    try {
      // 首要断言：换一种「打不开」的错误分类也必须降级（修复前这里会 ESTART）。
      assert.equal(started.service.server.listening, true);
      assert.ok(started.service.port > 0);
      const logs = unreadableLogs(started);
      assert.equal(logs.length, 1, `降级日志必须恰 1 条：${JSON.stringify(started.errors)}`);
      assert.match(logs[0] ?? '', /index\.db/, '日志要指出是哪个文件');

      const banner = started.info.filter((line) => line.includes('索引: 未构建（实时查 OpenViking）'));
      assert.equal(banner.length, 1, `启动 banner 应如实报「未构建」：${JSON.stringify(started.info)}`);

      const status = await getJson(started.url, '/api/index/status');
      assert.equal(status.status, 200, status.text);
      assert.deepEqual(status.body, { built: false, documents: 0, sections: 0 });

      // 语义不变：`ensure()` 仍不放行 → 重建仍是 500 EINDEX（不是 200 也不是 404）。
      const rebuild = await postJson(started.url, '/api/index/rebuild', {});
      assert.equal(rebuild.status, 500, rebuild.text);
      assert.equal(rebuild.body.error.code, 'EINDEX', rebuild.text);
      assert.equal(existsSync(dbPath), true, '降级/重建失败都不得删除用户那条 index.db');
    } finally {
      await stop(started);
    }
  });

  it('E2 损坏 index.db 经重建尝试 + 多次请求后字节逐字未变（不删/不改/不替换成空库）', async () => {
    const dir = makeTempDir('t9-corrupt-modes-immutable-');
    const dbPath = path.join(dir, 'index.db');
    writeFileSync(dbPath, CORRUPT_BYTES);
    const before = readFileSync(dbPath);
    const beforeHash = sha256(before);
    const started = await startAt(dir);
    try {
      const rebuild = await postJson(started.url, '/api/index/rebuild', {});
      assert.equal(rebuild.status, 500, rebuild.text);
      assert.equal(rebuild.body.error.code, 'EINDEX', rebuild.text);

      for (let i = 0; i < 3; i += 1) {
        const res = await postJson(started.url, '/api/search', { query: `immutable-${i}` });
        assert.equal(res.status, 200, res.text);
      }

      assert.equal(existsSync(dbPath), true, '坏文件必须仍在原位');
      const after = readFileSync(dbPath);
      assert.equal(after.length, before.length, '坏文件长度不得变化（未被截断/替换）');
      assert.equal(sha256(after), beforeHash, '坏文件内容必须逐字未变（重建失败不得就地改写）');
      // 一次性日志不被重建/请求打断（复位只发生在完整读取成功之后）。
      assert.equal(unreadableLogs(started).length, 1, JSON.stringify(started.errors));
    } finally {
      await stop(started);
    }
  });
});
