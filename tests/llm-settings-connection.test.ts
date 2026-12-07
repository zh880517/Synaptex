/**
 * T3 测试连接（`src/settings/llm-test.ts`，spec §4.3）。
 *
 * 全部用 mock fetch：断言 URL/请求头/超时/回退分支，以及 `detail` 的脱敏与长度。
 * 不写盘、不写用户目录、不发真实网络请求。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LLM_TEST_DETAIL_MAX,
  LLM_TEST_TIMEOUT_MS,
  redactLlmDetail,
  testLlmConnection,
} from '../src/settings/llm-test.js';

const BASE_INPUT = {
  baseUrl: 'https://llm.example.com/v1',
  model: 'deepseek-flash',
  apiKeyEnv: 'SYNAPTEX_TEST_KEY',
};

interface RecordedCall {
  url: string;
  init: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** 造一个按顺序返回预设响应的 mock fetch，并记录每次调用。 */
function makeFetch(...replies: Array<Response | Error>): {
  fetchImpl: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let index = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const reply = replies[index] ?? replies[replies.length - 1];
    index += 1;
    if (reply === undefined) throw new Error('mock fetch 没有更多响应');
    if (reply instanceof Error) throw reply;
    return reply;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const API_KEY = 'sk-canary-abcdef0123456789';

describe('llm-test：/models 优先', () => {
  it('200 且模型在列表 → ok:true（latencyMs 用注入时钟）', async () => {
    const { fetchImpl, calls } = makeFetch(jsonResponse({ data: [{ id: 'deepseek-flash' }] }));
    let clock = 1_000;
    const result = await testLlmConnection(BASE_INPUT, {
      fetchImpl,
      apiKey: API_KEY,
      now: () => {
        clock += 40;
        return clock;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.model, 'deepseek-flash');
    assert.equal(result.latencyMs >= 0, true);
    assert.equal(calls.length, 1, '拿到 200 就不回退');
    assert.equal(calls[0]?.url, 'https://llm.example.com/v1/models');
    assert.equal(calls[0]?.init.method, 'GET');
    const headers = calls[0]?.init.headers as Record<string, string>;
    assert.equal(headers.authorization, `Bearer ${API_KEY}`);
    assert.deepEqual(Object.keys(headers).sort(), ['accept', 'authorization'], '不得夹带其它敏感头');
  });

  it('200 但模型不在列表 → ok:true + detail 说明未确认', async () => {
    const { fetchImpl } = makeFetch(jsonResponse({ data: [{ id: 'other-model' }, { id: 'third-model' }] }));
    const result = await testLlmConnection(BASE_INPUT, { fetchImpl, apiKey: API_KEY });
    assert.equal(result.ok, true);
    assert.match(result.detail ?? '', /未出现在/);
    assert.match(result.detail ?? '', /2 个/);
  });

  it('无 key 时仍发匿名请求（不带 authorization 头）', async () => {
    const { fetchImpl, calls } = makeFetch(jsonResponse({ data: [{ id: 'deepseek-flash' }] }));
    const result = await testLlmConnection(BASE_INPUT, { fetchImpl, env: {} });
    assert.equal(result.ok, true);
    const headers = calls[0]?.init.headers as Record<string, string>;
    assert.equal('authorization' in headers, false);
  });
});

describe('llm-test：回退到 chat completion', () => {
  it('/models 404 → 回退 POST /chat/completions，body 含 model/max_tokens', async () => {
    const { fetchImpl, calls } = makeFetch(
      jsonResponse({ error: 'not found' }, 404),
      jsonResponse({ choices: [{ message: { content: 'pong' } }] }),
    );
    const result = await testLlmConnection(
      { ...BASE_INPUT, reasoningEffort: 'high' },
      { fetchImpl, apiKey: API_KEY },
    );
    assert.equal(result.ok, true);
    assert.match(result.detail ?? '', /改用 chat completions/, '应说明走了回退');
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.url, 'https://llm.example.com/v1/chat/completions');
    assert.equal(calls[1]?.init.method, 'POST');
    const body = JSON.parse(String(calls[1]?.init.body)) as Record<string, unknown>;
    assert.equal(body.model, 'deepseek-flash');
    assert.equal(body.max_tokens, 1);
    assert.equal(body.reasoning_effort, 'high', '显式档位必须带 reasoning_effort');
    assert.deepEqual(body.messages, [{ role: 'user', content: 'ping' }]);
  });

  it('auto/off 不发 reasoning_effort（off 的语义就是不发送参数）', async () => {
    for (const effort of ['auto', 'off'] as const) {
      const { fetchImpl, calls } = makeFetch(jsonResponse({}, 404), jsonResponse({}));
      await testLlmConnection({ ...BASE_INPUT, reasoningEffort: effort }, { fetchImpl, apiKey: API_KEY });
      const body = JSON.parse(String(calls[1]?.init.body)) as Record<string, unknown>;
      assert.equal('reasoning_effort' in body, false, `effort=${effort} 不应发送 reasoning_effort`);
    }
  });

  it('/models 401 → ok:false + detail 含 401，不回退', async () => {
    const { fetchImpl, calls } = makeFetch(jsonResponse({ error: 'unauthorized' }, 401));
    const result = await testLlmConnection(BASE_INPUT, { fetchImpl, apiKey: API_KEY });
    assert.equal(result.ok, false);
    assert.match(result.detail ?? '', /401/);
    assert.match(result.detail ?? '', /鉴权/);
    assert.equal(calls.length, 1, '鉴权失败不得回退');
  });

  it('chat 也失败 → ok:false + detail 含两个状态与脱敏后的 body', async () => {
    const { fetchImpl } = makeFetch(
      jsonResponse({}, 404),
      new Response(`upstream rejected key ${API_KEY} via Bearer ${API_KEY}`, { status: 400 }),
    );
    const result = await testLlmConnection(BASE_INPUT, { fetchImpl, apiKey: API_KEY });
    assert.equal(result.ok, false);
    const detail = result.detail ?? '';
    assert.match(detail, /HTTP 400/);
    assert.match(detail, /\/models 不可用（HTTP 404）/);
    assert.equal(detail.includes(API_KEY), false, 'detail 不得含 key');
    assert.match(detail, /\*\*\*/);
    assert.ok(detail.length <= LLM_TEST_DETAIL_MAX, `detail 长度 ${detail.length} 超限`);
  });
});

describe('llm-test：网络错误与超时', () => {
  it('网络异常（两步都失败）→ ok:false + 网络错误，不回显 key', async () => {
    const { fetchImpl } = makeFetch(
      new Error(`connect ECONNREFUSED (Authorization: Bearer ${API_KEY})`),
      new Error(`again ${API_KEY}`),
    );
    const result = await testLlmConnection(BASE_INPUT, { fetchImpl, apiKey: API_KEY });
    assert.equal(result.ok, false);
    assert.match(result.detail ?? '', /网络错误/);
    assert.equal((result.detail ?? '').includes(API_KEY), false);
  });

  it('超时 → ok:false + detail 含超时毫秒，latency ≥ timeoutMs', async () => {
    const hangingFetch = ((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as typeof fetch;
    let clock = 0;
    const result = await testLlmConnection(BASE_INPUT, {
      fetchImpl: hangingFetch,
      apiKey: API_KEY,
      timeoutMs: 30,
      now: () => {
        clock += 40;
        return clock;
      },
    });
    assert.equal(result.ok, false);
    assert.match(result.detail ?? '', /超时/);
    assert.match(result.detail ?? '', />30ms/);
    assert.ok(result.latencyMs >= 30, `latencyMs=${result.latencyMs} 应 ≥ 超时阈值`);
  });

  it('默认超时是 10s（spec §4.3）', () => {
    assert.equal(LLM_TEST_TIMEOUT_MS, 10_000);
  });
});

describe('llm-test：脱敏', () => {
  it('redactLlmDetail：抹 key 字面值 / Bearer / 授权头 / URL userinfo，并截断', () => {
    const raw = `Authorization: Bearer abc123
x-api-key: sekret
url https://user:pass@example.com/v1
key=${API_KEY}
${'x'.repeat(400)}`;
    const text = redactLlmDetail(raw, API_KEY);
    assert.equal(text.includes(API_KEY), false);
    assert.equal(text.includes('abc123'), false);
    assert.equal(text.includes('sekret'), false);
    assert.equal(text.includes('user:pass@'), false);
    assert.match(text, /\/\/\*\*\*@example\.com/);
    assert.ok(text.length <= LLM_TEST_DETAIL_MAX, `长度 ${text.length} 超限`);
  });

  it('redactLlmDetail：无 key 时也抹 Bearer 与授权头', () => {
    const text = redactLlmDetail('authorization: Bearer zzz\nx-api-key: yyy');
    assert.equal(text.includes('zzz'), false);
    assert.equal(text.includes('yyy'), false);
  });
});
