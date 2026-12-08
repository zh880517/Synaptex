/**
 * T4 P 系列：测试连接（`probeOpenVikingSource`）与按 source 构造 client。
 *
 * 断言口径：真实 HTTP（127.0.0.1 上的 mock），断言**返回值**（`ok/latencyMs/origin/kbReachable/health/error`）
 * 与请求序列，不断言「没抛错」；全程不落盘（P12 断言临时目录文件清单不变）。
 */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createOpenVikingClient, PROBE_ERROR_MAX, probeOpenVikingSource } from '../src/kb/openviking.js';
import { cleanupTempDir, makeTempDir } from './helpers/tmp.js';
import { startOpenVikingMock } from './helpers/openviking-mock.js';

const DOC_A = '# A 标题\n\n正文 A\n\n## A-1\n\n子节 A1\n';
const DOC_B = '# B 标题\n\n正文 B\n';

const DOCS = [
  { uri: 'viking://kb/a/A.md', content: DOC_A },
  { uri: 'viking://kb/b/B.md', content: DOC_B },
];

describe('测试连接：成功路径', () => {
  it('P1 health 200 + ls 200 → ok/kbReachable/health 正确，origin 不含 userinfo', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    try {
      const result = await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/a' });
      assert.equal(result.ok, true);
      assert.equal(result.kbReachable, true);
      assert.equal(result.health, 'ok');
      assert.equal(result.error, undefined);
      assert.equal(result.origin, `http://127.0.0.1:${mock.port}`);
      assert.ok(result.latencyMs >= 0, `latencyMs 应为非负：${result.latencyMs}`);
    } finally {
      await mock.close();
    }
  });

  it('P2 health 200 但 body 非 JSON → 仍 ok:true（health 缺省）', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS, health: { body: 'OK' } });
    try {
      const result = await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/a' });
      assert.equal(result.ok, true);
      assert.equal(result.health, undefined);
      assert.equal(result.kbReachable, true);
    } finally {
      await mock.close();
    }
  });

  it('P6 ls 返回空 result（空 KB）→ ok:true, kbReachable:true', async () => {
    const mock = await startOpenVikingMock({ docs: [] });
    try {
      const result = await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/empty' });
      assert.equal(result.ok, true);
      assert.equal(result.kbReachable, true);
    } finally {
      await mock.close();
    }
  });
});

describe('测试连接：失败路径可读', () => {
  it('P3 health 500 → ok:false 且 error 含 HTTP 500 与 origin', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS, health: { status: 500 } });
    try {
      const result = await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/a' });
      assert.equal(result.ok, false);
      assert.equal(result.kbReachable, false);
      assert.ok(result.error !== undefined);
      assert.match(result.error, /HTTP 500/);
      assert.ok(result.error.includes(`http://127.0.0.1:${mock.port}`), result.error);
    } finally {
      await mock.close();
    }
  });

  it('P4 health 200 + ls 404 → ok:false, kbReachable:false，error 含 404 与 kbUri 提示', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS, failLs: () => 404 });
    try {
      const result = await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/missing' });
      assert.equal(result.ok, false);
      assert.equal(result.kbReachable, false);
      assert.equal(result.health, 'ok', '/health 成功时仍应回显 status');
      assert.ok(result.error !== undefined);
      assert.match(result.error, /404/);
      assert.match(result.error, /kbUri/);
    } finally {
      await mock.close();
    }
  });

  it('P5 ls 返回缺 result 数组 → ok:false，error 含「响应形状」', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS, failLs: () => undefined });
    // 用一个只回 `{status:'ok'}` 的假 fetch 覆盖形状缺陷（mock 的 ls 总是带 result）。
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    };
    try {
      const result = await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/a', fetchImpl: fakeFetch });
      assert.equal(result.ok, false);
      assert.ok(result.error !== undefined);
      assert.match(result.error, /响应形状/);
    } finally {
      await mock.close();
    }
  });

  it('P7 连接被拒（未监听端口）→ ok:false，error 含「无法连接」与 origin', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const url = mock.url;
    const port = mock.port;
    await mock.close();
    const result = await probeOpenVikingSource({ baseUrl: url, kbUri: 'viking://kb/a', timeoutMs: 2_000 });
    assert.equal(result.ok, false);
    assert.equal(result.kbReachable, false);
    assert.ok(result.error !== undefined, `应给出错误：${JSON.stringify(result)}`);
    assert.match(result.error, /无法连接/);
    assert.ok(result.error.includes(`http://127.0.0.1:${port}`), result.error);
  });

  it('P8 超时（mock 不响应 + timeoutMs:30）→ ok:false，error 含「超时」，耗时 < 2s', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS, hang: true });
    try {
      const started = Date.now();
      const result = await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/a', timeoutMs: 30 });
      const elapsed = Date.now() - started;
      assert.equal(result.ok, false);
      assert.ok(result.error !== undefined);
      assert.match(result.error, /超时/);
      assert.ok(elapsed < 2_000, `应在 2s 内返回，实际 ${elapsed}ms`);
    } finally {
      await mock.close();
    }
  });

  it('P9 注入含 userinfo 的 baseUrl → origin 与 error 均不含凭据明文', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    const userinfo = mock.url.replace('http://', 'http://alice:s3cr3t@');
    try {
      // ① 成功路径：origin 只保留 协议//host:port（URL 解析天然剔除 userinfo）。
      const ok = await probeOpenVikingSource({ baseUrl: userinfo, kbUri: 'viking://kb/a' });
      assert.equal(ok.origin, `http://127.0.0.1:${mock.port}`);
      assert.equal(ok.origin.includes('alice'), false);
      // ② 失败路径：错误文本必须脱敏。
      const failing = await startOpenVikingMock({ docs: DOCS, health: { status: 500 }, errorBody: 'boom http://alice:s3cr3t@h/x' });
      try {
        const failed = await probeOpenVikingSource({
          baseUrl: userinfo.replace(`:${mock.port}`, `:${failing.port}`),
          kbUri: 'viking://kb/a',
        });
        assert.equal(failed.ok, false);
        assert.ok(failed.error !== undefined);
        assert.equal(failed.error.includes('alice'), false, failed.error);
        assert.equal(failed.error.includes('s3cr3t'), false, failed.error);
        assert.match(failed.error, /\*\*\*/);
      } finally {
        await failing.close();
      }
    } finally {
      await mock.close();
    }
  });

  it('P13 超长错误体不进 error：保留「HTTP 500」与地址、不含响应体指纹、长度封顶', async () => {
    // 4KB 响应体里埋一个指纹：若实现把响应体拼进 error，下面两条「不含」断言至少破一条
    // （旧写法只断言 length ≤ 200——消息天然只有几十字符，等于没证明体被排除）。
    const fingerprint = 'BODY-FINGERPRINT-7f3c';
    const huge = `${'y'.repeat(4_000)}${fingerprint}`;
    const mock = await startOpenVikingMock({ docs: DOCS, health: { status: 500 }, errorBody: huge });
    try {
      const result = await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/a' });
      assert.equal(result.ok, false);
      assert.ok(result.error !== undefined);
      // ① 有用信息保留：状态码与已脱敏地址（不是"失败"二字，也不是空）。
      assert.match(result.error, /^健康检查失败：HTTP 500/, result.error);
      assert.ok(result.error.includes(`http://127.0.0.1:${mock.port}`), result.error);
      // ② 响应体不泄漏：长串与指纹都不得出现。
      assert.equal(result.error.includes(fingerprint), false, result.error);
      assert.equal(/y{16,}/.test(result.error), false, result.error);
      // ③ 上限口径仍是 200（用常量断言，改常量时测试跟着走）。
      assert.ok(result.error.length <= PROBE_ERROR_MAX, `error 长度 ${result.error.length} 应 ≤ ${PROBE_ERROR_MAX}`);
    } finally {
      await mock.close();
    }
  });

  it('P13b 原始错误信息超长 → 截断到 PROBE_ERROR_MAX 并以省略号结尾（截断真的生效）', async () => {
    // 走 describeProbeError 的「请求失败：<message>」分支：注入一个必抛、message 极长的 fetch，
    // 制造 >200 的原文——这是唯一能验证 sanitizeProbeText 截断分支（而非天然短消息）的路径。
    const boomFetch: typeof fetch = async () => {
      throw new Error(`boom ${'z'.repeat(4_000)}`);
    };
    const result = await probeOpenVikingSource({
      baseUrl: 'http://127.0.0.1:9',
      kbUri: 'viking://kb/a',
      fetchImpl: boomFetch,
    });
    assert.equal(result.ok, false);
    assert.ok(result.error !== undefined);
    assert.equal(result.error.length, PROBE_ERROR_MAX, '超长原文必须被截到上限');
    assert.ok(result.error.endsWith('…'), `截断标记缺失：${result.error.slice(-8)}`);
    assert.match(result.error, /^请求失败：boom z{4}/, '截断后仍保留原文前缀（可诊断）');
  });
});

describe('测试连接：请求形状与只读', () => {
  it('P10 请求顺序 health → fs/ls', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    try {
      await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/a' });
      const paths = mock.hits.map((hit) => hit.split('?')[0]);
      assert.deepEqual(paths, ['GET /health', 'GET /api/v1/fs/ls']);
    } finally {
      await mock.close();
    }
  });

  it('P11 ls 查询串含 uri / recursive=false / simple=false / limit=1', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    try {
      await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/a' });
      const lsHit = mock.hits.find((hit) => hit.startsWith('GET /api/v1/fs/ls?'));
      assert.ok(lsHit !== undefined, `未命中 ls：${mock.hits.join(' | ')}`);
      const query = new URLSearchParams(lsHit.slice(lsHit.indexOf('?') + 1));
      assert.equal(query.get('uri'), 'viking://kb/a');
      assert.equal(query.get('recursive'), 'false');
      assert.equal(query.get('simple'), 'false');
      assert.equal(query.get('limit'), '1');
    } finally {
      await mock.close();
    }
  });

  it('P12 探针不写盘：调用前后临时目录文件清单不变', async () => {
    const dir = makeTempDir('t4-probe-readonly-');
    const mock = await startOpenVikingMock({ docs: DOCS });
    try {
      const before = readdirSync(dir).sort();
      await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/a' });
      await probeOpenVikingSource({ baseUrl: mock.url, kbUri: 'viking://kb/missing' });
      const after = readdirSync(dir).sort();
      assert.deepEqual(after, before, '测试连接不得在数据目录落任何文件');
    } finally {
      await mock.close();
      cleanupTempDir(dir);
    }
  });

  it('P14 createOpenVikingClient(source) 的 listFiles/readContent 可用（转发实现回归）', async () => {
    const mock = await startOpenVikingMock({ docs: DOCS });
    try {
      const client = createOpenVikingClient({ baseUrl: mock.url, kbUri: 'viking://kb/a' });
      const files = await client.listFiles?.();
      assert.deepEqual(files?.map((file) => file.uri), ['viking://kb/a/A.md']);
      assert.equal(await client.readContent?.('viking://kb/a/A.md'), DOC_A);
    } finally {
      await mock.close();
    }
  });
});
