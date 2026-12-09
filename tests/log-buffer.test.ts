/**
 * P4-A：进程内日志环形缓冲（`src/service/log-buffer.ts`，33 例）。
 *
 * 断言口径：环满丢旧 + `dropped`、视图 `limit` 钳位、300 字符 / 64KB 上限、四类脱敏 canary、
 * `tee` 双通道与失败隔离、`snapshot` 纯读深拷贝。
 *
 * 全部纯内存，**不写任何文件**（不碰 `.tmp`、不碰真实 home）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { REBUILD_ERROR_CHARS } from '../src/settings/index.js';
import {
  LOG_BUFFER_MAX_BYTES,
  LOG_BUFFER_MAX_ENTRIES,
  LOG_ENTRY_OVERHEAD_BYTES,
  LOG_LINE_CHARS,
  LOG_VIEW_LIMIT_DEFAULT,
  LOG_VIEW_LIMIT_MAX,
  LOG_VIEW_MAX_BYTES,
  clampLogLimit,
  createLogBuffer,
  redactLogText,
  teeLog,
} from '../src/service/log-buffer.js';
import type { LogBuffer, LogLevel } from '../src/service/log-buffer.js';

/** 固定时钟（每调用一次前进 1ms，保证 `at` 单调）。 */
function clock(startMs = Date.UTC(2026, 11, 9, 0, 0, 0)): () => Date {
  let current = startMs;
  return () => {
    const value = new Date(current);
    current += 1;
    return value;
  };
}

describe('P4-A 日志缓冲 A：环上限与纯读', () => {
  it('A1 默认上限：501 条 → 只留 500、dropped=1、视图只回最新 200 条', () => {
    const buffer = createLogBuffer({ now: clock() });
    for (let index = 0; index < LOG_BUFFER_MAX_ENTRIES + 1; index += 1) buffer.info(`line-${index}`);
    const view = buffer.snapshot(LOG_BUFFER_MAX_ENTRIES);
    assert.equal(view.total, LOG_BUFFER_MAX_ENTRIES, '环内保留 500 条');
    assert.equal(buffer.size, LOG_BUFFER_MAX_ENTRIES);
    assert.equal(view.dropped, 1, '只丢最旧的 1 条');
    assert.equal(view.limit, LOG_VIEW_LIMIT_MAX, 'limit 500 被钳到 200');
    assert.equal(view.lines.length, LOG_VIEW_LIMIT_MAX);
    assert.equal(view.lines[0]?.message, 'line-301', '视图是尾部 200 条（line-301 … line-500）');
    assert.equal(view.lines.at(-1)?.message, `line-${LOG_BUFFER_MAX_ENTRIES}`);
    assert.equal(view.truncated, true, 'dropped>0 → truncated');
  });

  it('A2 maxEntries=3 写 5 条 → 保留后 3 条、dropped=2', () => {
    const buffer = createLogBuffer({ maxEntries: 3, now: clock() });
    for (const text of ['a', 'b', 'c', 'd', 'e']) buffer.info(text);
    const view = buffer.snapshot(10);
    assert.equal(view.total, 3);
    assert.equal(view.dropped, 2);
    assert.deepEqual(view.lines.map((line) => line.message), ['c', 'd', 'e']);
  });

  it('A3 maxBytes 超限即丢旧：bytes 不超上限、dropped>0', () => {
    const buffer = createLogBuffer({ maxBytes: 200, now: clock() });
    for (let index = 0; index < 3; index += 1) buffer.info('x'.repeat(100));
    const view = buffer.snapshot();
    assert.ok(view.bytes <= 200, `bytes=${view.bytes} 应 ≤ 200`);
    assert.equal(view.total, 1);
    assert.equal(view.dropped, 2);
    // 计账口径：message 的 UTF-8 字节 + 每条固定开销
    assert.equal(view.bytes, 100 + LOG_ENTRY_OVERHEAD_BYTES);
  });

  it('A4 maxBytes=1 写 1 条 → 至少保留 1 条（不出现「刚写就空」）', () => {
    const buffer = createLogBuffer({ maxBytes: 1, now: clock() });
    buffer.info('只有这一条');
    const view = buffer.snapshot();
    assert.equal(view.total, 1);
    assert.equal(view.dropped, 0);
    assert.deepEqual(view.lines.map((line) => line.message), ['只有这一条']);
  });

  it('A5 snapshot 纯读 + 深拷贝：连调两次结果相同，改返回值不影响内部', () => {
    const buffer = createLogBuffer({ now: clock() });
    buffer.info('one');
    buffer.error('two');
    const first = buffer.snapshot();
    const second = buffer.snapshot();
    assert.deepEqual(first, second);
    assert.equal(buffer.size, 2);
    (first.lines[0] as { message: string }).message = 'tampered';
    (first.lines as unknown as unknown[]).pop();
    const third = buffer.snapshot();
    assert.deepEqual(third.lines.map((line) => line.message), ['one', 'two'], '内部状态不受返回值影响');
    assert.equal(third.total, 2);
  });
});

describe('P4-A 日志缓冲 B：limit 钳位', () => {
  it('B1 缺省/空串/null → 200（不报错）', () => {
    assert.equal(LOG_VIEW_LIMIT_DEFAULT, 200);
    assert.equal(LOG_VIEW_LIMIT_MAX, 200);
    for (const raw of [undefined, '', '   ', null]) {
      assert.equal(clampLogLimit(raw), 200, `raw=${String(raw)}`);
    }
  });

  it('B2 limit=1 → 1（只回最新一条）', () => {
    const buffer = createLogBuffer({ now: clock() });
    buffer.info('old');
    buffer.info('new');
    assert.equal(clampLogLimit(1), 1);
    assert.equal(clampLogLimit('1'), 1);
    const view = buffer.snapshot(1);
    assert.equal(view.limit, 1);
    assert.deepEqual(view.lines.map((line) => line.message), ['new']);
  });

  it('B3 limit=999 → 上限 200', () => {
    assert.equal(clampLogLimit(999), 200);
    assert.equal(clampLogLimit('999'), 200);
  });

  it('B4 limit=0 → 200（0 表示「用缺省」，不是「返回空」）', () => {
    assert.equal(clampLogLimit(0), 200);
    assert.equal(clampLogLimit('0'), 200);
  });

  it('B5 limit=abc → 200', () => {
    assert.equal(clampLogLimit('abc'), 200);
    assert.equal(clampLogLimit('12abc'), 200);
  });

  it('B6 limit=-3 → 200', () => {
    assert.equal(clampLogLimit(-3), 200);
    assert.equal(clampLogLimit('-3'), 200);
    assert.equal(clampLogLimit(-1.5), 200);
  });
});

describe('P4-A 日志缓冲 C：单条与视图上限', () => {
  it('C1 单条 400 字符 → 截到 300 且以 … 结尾', () => {
    const buffer = createLogBuffer({ now: clock() });
    buffer.info('a'.repeat(400));
    const message = buffer.snapshot().lines[0]?.message ?? '';
    assert.equal(message.length, LOG_LINE_CHARS);
    assert.equal(message.endsWith('…'), true);
    assert.equal(message.slice(0, -1), 'a'.repeat(LOG_LINE_CHARS - 1));
  });

  it('C2 大量长行 → lines 的 JSON 字节 ≤ 64KB 且 truncated', () => {
    const buffer = createLogBuffer({ now: clock() });
    // 300 个 CJK 字符（3 字节/字符）→ 单条约 932 字节计账；200 条会超 64KB。
    const long = '汉'.repeat(LOG_LINE_CHARS);
    for (let index = 0; index < 300; index += 1) buffer.info(`${index}-${long}`);
    const view = buffer.snapshot(LOG_VIEW_LIMIT_MAX);
    const bytes = Buffer.byteLength(JSON.stringify(view.lines), 'utf8');
    assert.ok(bytes <= LOG_VIEW_MAX_BYTES, `lines JSON=${bytes} 应 ≤ 64KB`);
    assert.ok(view.lines.length < LOG_VIEW_LIMIT_MAX, `应被 64KB 截断，实际 ${view.lines.length} 条`);
    assert.ok(view.lines.length > 0, '至少给 1 条');
    assert.equal(view.truncated, true);
  });

  it('C5 F2 边界：200 条 × 266 字符 → 数组括号/逗号计入预算，裁到 199 条且 JSON ≤ 64KB', () => {
    const buffer = createLogBuffer({ now: clock() });
    for (let index = 0; index < 200; index += 1) buffer.info('x'.repeat(266));
    const view = buffer.snapshot(LOG_VIEW_LIMIT_MAX);
    const bytes = Buffer.byteLength(JSON.stringify(view.lines), 'utf8');
    // 每条约 327 B（at/level/message 的 JSON）+ 逗号 → 200 条会到 65.6KB，必须裁掉最旧 1 条。
    assert.equal(view.lines.length, 199, '恰好裁掉最旧 1 条');
    assert.ok(bytes <= LOG_VIEW_MAX_BYTES, `lines JSON=${bytes} 应 ≤ 64KB`);
    assert.equal(view.truncated, true, '裁掉了就必须标 truncated');
    assert.equal(view.total, 200);
    assert.equal(view.dropped, 0);
  });

  it('C3 dropped>0 → truncated', () => {
    const buffer = createLogBuffer({ maxEntries: 2, now: clock() });
    buffer.info('1');
    buffer.info('2');
    buffer.info('3');
    const view = buffer.snapshot(10);
    assert.equal(view.dropped, 1);
    assert.equal(view.lines.length, view.total);
    assert.equal(view.truncated, true, 'dropped>0 时即使取满也要标记 truncated');
  });

  it('C4 lines.length<total → truncated（limit 小于总数）', () => {
    const buffer = createLogBuffer({ now: clock() });
    for (const text of ['1', '2', '3', '4', '5']) buffer.info(text);
    const view = buffer.snapshot(2);
    assert.equal(view.total, 5);
    assert.equal(view.lines.length, 2);
    assert.equal(view.dropped, 0);
    assert.equal(view.truncated, true);
    assert.deepEqual(view.lines.map((line) => line.message), ['4', '5'], '取最新 2 条');
  });
});

describe('P4-A 日志缓冲 D：脱敏（四类 canary）', () => {
  it('D1 api_key=… → ***（值不出现）', () => {
    const text = redactLogText('provider api_key=abc123DEF456 ok');
    assert.equal(text.includes('abc123DEF456'), false, text);
    assert.equal(text.includes('api_key=***'), true, text);
    assert.equal(redactLogText('apikey: s3cr3t-value').includes('s3cr3t-value'), false);
    assert.equal(redactLogText('{"secret":"top-secret"}').includes('top-secret'), false);
  });

  it('D2 Authorization 整段值打码：Bearer 短 token / Basic / Digest 都不漏（F4）', () => {
    for (const token of ['abc', 'sh0rt', 'abcdefgh']) {
      const text = redactLogText(`headers: Authorization: Bearer ${token}`);
      assert.equal(text.includes(token), false, `短 token ${token} 必须打码：${text}`);
      assert.equal(text.includes('***'), true, text);
    }
    // 单独的 bearer 也要打码
    assert.equal(redactLogText('sent bearer abcdef123').includes('abcdef123'), false);
    // 大小写不敏感
    assert.equal(redactLogText('AUTHORIZATION: BEARER TOPSECRET1').includes('TOPSECRET1'), false);
    // F4：Basic 的 base64 凭据、Digest 的 username/response 都必须整体消失
    const basic = redactLogText('Authorization: Basic dXNlcjpwYXNz');
    assert.equal(basic.includes('dXNlcjpwYXNz'), false, basic);
    assert.match(basic, /authorization: \*\*\*/i);
    const proxy = redactLogText('Proxy-Authorization: Basic cHJveHk6c2VjcmV0');
    assert.equal(proxy.includes('cHJveHk6c2VjcmV0'), false, proxy);
    const digest = redactLogText('Authorization: Digest username="u", response="abc123def"');
    assert.equal(digest.includes('response'), false, digest);
    assert.equal(digest.includes('abc123def'), false, digest);
    assert.equal(digest.includes('username'), false, digest);
    // 整段值打码不误伤下一行（\r\n 是边界）
    const twoLines = redactLogText('Authorization: Basic AAA\nX-Trace: keep-me');
    assert.equal(twoLines.includes('AAA'), false, twoLines);
    assert.equal(twoLines.includes('keep-me'), true, twoLines);
  });

  it('D8 F7 JSON 引号键：{"authorization":"Basic …"} 的 base64 也不出现', () => {
    const basic = redactLogText('{"authorization":"Basic dXNlcjpwYXNz"}');
    assert.equal(basic.includes('dXNlcjpwYXNz'), false, basic);
    assert.equal(basic.includes('***'), true, basic);
    const proxy = redactLogText('{"proxy-authorization":"Basic cHJveHk6c2VjcmV0"}');
    assert.equal(proxy.includes('cHJveHk6c2VjcmV0'), false, proxy);
    const bearer = redactLogText('{"Authorization":"Bearer abc"}');
    assert.equal(bearer.includes('abc'), false, bearer);
    // F10-③：JSON 里的 Digest 也要整体打码（username/response 不出现）
    const digest = redactLogText('{"authorization":"Digest username=\\"u\\", response=\\"abc123def\\""}');
    assert.equal(digest.includes('username'), false, digest);
    assert.equal(digest.includes('abc123def'), false, digest);
    // 键名后带引号但不构成 header 的普通文本不误伤
    assert.equal(
      redactLogText('the authorization "model" is documented'),
      'the authorization "model" is documented',
    );
    // 缓冲视图同样不泄漏
    const buffer = createLogBuffer({ now: clock() });
    buffer.error('{"authorization":"Basic Q0FOQVJZOkpTT04="}');
    assert.equal(JSON.stringify(buffer.snapshot()).includes('Q0FOQVJZOkpTT04='), false);
  });

  it('D3 sk- 令牌 → sk-***；desk-lamp 等普通词不误伤', () => {
    const text = redactLogText('key sk-abcdef123456 leaked');
    assert.equal(text.includes('abcdef123456'), false, text);
    assert.equal(text.includes('sk-***'), true, text);
    assert.equal(redactLogText('bought a desk-lamp today'), 'bought a desk-lamp today');
    assert.equal(redactLogText('sk-abc is too short'), 'sk-abc is too short', '{6,} 闸门');
  });

  it('D4 URL userinfo → //***@（复用 diff.ts 单点）', () => {
    const text = redactLogText('probe http://u:p@127.0.0.1:1933/health failed');
    assert.equal(text.includes('u:p@'), false, text);
    assert.equal(text.includes('//***@127.0.0.1:1933/health'), true, text);
  });

  it('D5 多行栈 → 单行（不含 \\n / \\r / \\t）', () => {
    const text = redactLogText('Error: boom\n    at foo (a.ts:1:1)\r\n\tat bar (b.ts:2:2)');
    assert.equal(/[\r\n\t]/.test(text), false, text);
    assert.equal(text.includes('Error: boom'), true);
    assert.equal(text.includes('at foo'), true);
  });

  it('D6 控制字符 → 空格', () => {
    const text = redactLogText('a\u0000b\u0007c\u001fd');
    assert.equal(text, 'a b c d');
  });

  it('D7 空串/空白 → （空行）（全量 canary 扫描一起做，含 Basic 凭据）', () => {
    assert.equal(redactLogText(''), '（空行）');
    assert.equal(redactLogText('   '), '（空行）');
    const buffer = createLogBuffer({ now: clock() });
    buffer.error('sk-CANARY123456 api_key=CANARYVALUE Authorization: Bearer CANARYTOKEN');
    buffer.error('Authorization: Basic Q0FOQVJZOkJBU0lD');
    buffer.info('http://CANARYUSER:CANARYPASS@host/x');
    const dumped = JSON.stringify(buffer.snapshot());
    for (const canary of [
      'CANARY123456',
      'CANARYVALUE',
      'CANARYTOKEN',
      'CANARYUSER',
      'CANARYPASS',
      'Q0FOQVJZOkJBU0lD',
    ]) {
      assert.equal(dumped.includes(canary), false, `${canary} 不得出现在视图里`);
    }
  });
});

describe('P4-A 日志缓冲 E：不变式', () => {
  it('E1 level 与调用通道一致（info/error 两条）', () => {
    const buffer = createLogBuffer({ now: clock() });
    buffer.info('via-info');
    buffer.error('via-error');
    const levels: LogLevel[] = buffer.snapshot().lines.map((line) => line.level);
    assert.deepEqual(levels, ['info', 'error']);
  });

  it('E2 at 是 ISO 且单调不减', () => {
    const buffer = createLogBuffer({ now: clock() });
    for (const text of ['1', '2', '3']) buffer.info(text);
    const stamps = buffer.snapshot().lines.map((line) => line.at);
    for (const stamp of stamps) {
      assert.equal(Number.isNaN(Date.parse(stamp)), false, `at 必须可解析：${stamp}`);
      assert.equal(new Date(stamp).toISOString(), stamp, 'at 必须是 ISO 串');
    }
    const sorted = [...stamps].sort();
    assert.deepEqual(stamps, sorted, 'at 单调不减');
  });

  it('E3 常量口径：单条 300 与 P3 同源；环上限 500 条 / 256KB（防漂移）', () => {
    assert.equal(LOG_LINE_CHARS, 300);
    assert.equal(LOG_LINE_CHARS, REBUILD_ERROR_CHARS);
    assert.equal(LOG_BUFFER_MAX_ENTRIES, 500);
    assert.equal(LOG_BUFFER_MAX_BYTES, 256 * 1024);
    assert.equal(LOG_ENTRY_OVERHEAD_BYTES, 32);
    assert.equal(LOG_VIEW_LIMIT_MAX, 200);
  });
});

describe('P4-A 日志缓冲 F：tee 双通道与失败隔离', () => {
  it('F1 sink 收到原样 message（未脱敏/未截断），缓冲同时入列', () => {
    const seen: string[] = [];
    const buffer = createLogBuffer({ now: clock() });
    const sink = (message: string): void => {
      seen.push(message);
    };
    const info = teeLog(buffer, 'info', sink);
    const raw = '  raw   line  ';
    info(raw);
    assert.deepEqual(seen, [raw], 'sink 收到的是原样字符串（不被清洗）');
    assert.equal(buffer.snapshot().lines[0]?.message, 'raw line', '缓冲里是清洗后的单行');
  });

  it('F2 缓冲抛错 → sink 仍被调用一次（旁路异常不影响原 logger）', () => {
    const seen: string[] = [];
    const broken: LogBuffer = {
      info() {
        throw new Error('buffer boom');
      },
      error() {
        throw new Error('buffer boom');
      },
      snapshot() {
        throw new Error('buffer boom');
      },
      get size(): number {
        return 0;
      },
    };
    const info = teeLog(broken, 'info', (message) => seen.push(message));
    assert.doesNotThrow(() => info('hello'));
    assert.deepEqual(seen, ['hello']);
  });

  it('F2b 真实缓冲内部抛错（注入 now 抛）→ 直接调用与经 teeLog 都不抛、size 不增（F5/F8）', () => {
    const seen: string[] = [];
    const buffer = createLogBuffer({
      now: () => {
        throw new Error('now boom');
      },
    });
    // F8：**直接**调用 `LogBuffer.info/error`（不经过 teeLog）才能反证 `record` 的内层 try/catch。
    assert.doesNotThrow(() => buffer.info('direct'));
    assert.doesNotThrow(() => buffer.error('direct-error'));
    assert.equal(buffer.size, 0, 'record 的内层 catch 吞掉了异常，没留下半条');
    assert.doesNotThrow(() => buffer.snapshot());
    assert.deepEqual(buffer.snapshot().lines, []);

    // 再经 teeLog 验证双保险：sink 照样收到（缓冲侧异常不影响原 logger）。
    const info = teeLog(buffer, 'info', (message) => seen.push(message));
    assert.doesNotThrow(() => info('真实注入'));
    assert.deepEqual(seen, ['真实注入'], 'sink 仍被调用一次');
    assert.equal(buffer.size, 0);
  });

  it('F3 sink 抛错 → 异常照常上抛（改造前语义不变）', () => {
    const buffer = createLogBuffer({ now: clock() });
    const error = teeLog(buffer, 'error', () => {
      throw new Error('sink boom');
    });
    assert.throws(() => error('x'), /sink boom/);
    assert.equal(buffer.size, 1, '缓冲侧仍已入列（先写缓冲）');
  });
});

describe('P4-A 日志缓冲 G：防御', () => {
  it('G1 非字符串入参不抛且落成字符串', () => {
    const buffer = createLogBuffer({ now: clock() });
    assert.doesNotThrow(() => {
      buffer.info(123);
      buffer.error(null);
      buffer.info(undefined);
      buffer.info({ a: 1 });
      buffer.info(Symbol('sym'));
      buffer.error(new Error('只有消息'));
    });
    const lines = buffer.snapshot().lines;
    assert.equal(lines.length, 6);
    for (const line of lines) {
      assert.equal(typeof line.message, 'string');
      assert.ok(line.message.length > 0);
    }
    assert.equal(lines[1]?.message, 'null');
    assert.equal(lines[5]?.message, '只有消息', 'Error 只取 message（不采集栈）');
  });

  it("G2 snapshot('1e3') → 200（非整数串按数值钳位）", () => {
    assert.equal(clampLogLimit('1e3'), 200);
    const buffer = createLogBuffer({ now: clock() });
    buffer.info('x');
    assert.equal(buffer.snapshot('1e3').limit, 200);
  });
});
