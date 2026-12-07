/**
 * T3 Important 回归（I-2）：`clearKey` 后 CitationVerifier 不得再持有/发送旧 key。
 *
 * 两个层次：
 * 1. 单元：`CitationVerifier` 的 `apiKeyProvider` 惰性取 key（无 key 不发请求）；
 * 2. 接线：`buildAnswerService` 构造的 verifier 用 env 惰性 provider —— 删除 env 后 verify 不发请求。
 *
 * 修复前证据：`verifier.apiKey` 在构造期被复制，clear 后仍带 `Bearer <old>`（探针 I-2）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CitationVerifier } from '../src/answer/citation-verifier.js';
import { defaultConfig } from '../src/config.js';
import { buildAnswerService } from '../src/service/assemble.js';
import type { AnswerDigest, GatewayRunner, KbSection, SectionStore } from '../src/types.js';
import type { AppConfig } from '../src/types.js';

const KEY_ENV = 'SYNAPTEX_T3FIX_VERIFIER_KEY';
const OLD_KEY = 'sk-verifier-old-key';

const SECTIONS: SectionStore = {
  getSections: (uri: string): KbSection[] => [
    { uri, heading: 'H', level: 2, text: '正文内容，直接支持结论。' },
  ],
};

const DIGEST: AnswerDigest = {
  points: [{ text: '结论一', citations: ['viking://resources/x#H'] }],
  citations: ['viking://resources/x#H'],
  chars: 3,
  tokensEstimate: 2,
};

interface CapturedRequest {
  url: string;
  authorization: string | undefined;
}

/** fake fetch：记录请求头并返回一个合法 verifier 响应。 */
function makeFakeFetch(captured: CapturedRequest[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    captured.push({ url: String(url), authorization: headers?.authorization });
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"supported":[1]}' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

describe('I-2：CitationVerifier 惰性取 key', () => {
  it('provider 从"有 key"变为"无 key"：第一次带 Bearer，第二次完全不发请求', async () => {
    const captured: CapturedRequest[] = [];
    let key: string | undefined = OLD_KEY;
    const verifier = new CitationVerifier({
      baseUrl: 'https://llm.example.com/v1',
      model: 'deepseek-flash',
      apiKeyProvider: () => key,
      fetchImpl: makeFakeFetch(captured),
    });
    try {
      const first = await verifier.verify(DIGEST, SECTIONS);
      assert.equal(first.points.length, 1, '有 key 时正常校验');
      assert.deepEqual(captured.map((entry) => entry.authorization), [`Bearer ${OLD_KEY}`]);

      key = undefined;
      const second = await verifier.verify(DIGEST, SECTIONS);
      assert.equal(captured.length, 1, '无 key 时不得发请求（修复前会再发一次旧 key）');
      assert.deepEqual(second, DIGEST, '无 key 时原样返回答案（不因校验器不可用误删）');
    } finally {
      // 无全局状态需要清理（key 是测试局部变量）。
    }
  });

  it('静态 apiKey 兼容旧调用点；provider 优先于静态值', async () => {
    const captured: CapturedRequest[] = [];
    const staticOnly = new CitationVerifier({
      baseUrl: 'https://llm.example.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-static',
      fetchImpl: makeFakeFetch(captured),
    });
    await staticOnly.verify(DIGEST, SECTIONS);
    assert.equal(captured[0]?.authorization, 'Bearer sk-static');

    const captured2: CapturedRequest[] = [];
    const providerWins = new CitationVerifier({
      baseUrl: 'https://llm.example.com/v1',
      model: 'deepseek-flash',
      apiKey: 'sk-static',
      apiKeyProvider: () => 'sk-provider',
      fetchImpl: makeFakeFetch(captured2),
    });
    await providerWins.verify(DIGEST, SECTIONS);
    assert.equal(captured2[0]?.authorization, 'Bearer sk-provider');
  });

  it('接线：buildAnswerService（strict）的 verifier 删 env 后不再发请求', async () => {
    const config: AppConfig = {
      ...defaultConfig(),
      llm: {
        baseUrl: 'https://llm.example.com/v1',
        model: 'deepseek-flash',
        apiKeyEnv: KEY_ENV,
        api: 'chat-completions',
        reasoningEffort: 'auto',
      },
      answer: { ...defaultConfig().answer!, citationCheck: 'strict', timeoutMs: 5_000 },
    };
    const previous = process.env[KEY_ENV];
    process.env[KEY_ENV] = OLD_KEY;
    try {
      const gateway: GatewayRunner = {
        async search() {
          throw new Error('unused');
        },
      };
      const answer = buildAnswerService(config, SECTIONS, gateway, () => undefined);
      assert.ok(answer, '有 key + sections 时必须构造 AnswerService');
      const verifier = (answer as unknown as { verifier: CitationVerifier }).verifier;
      assert.ok(verifier, 'strict 必须带 verifier');
      const captured: CapturedRequest[] = [];
      (verifier as unknown as { fetchImpl: typeof fetch }).fetchImpl = makeFakeFetch(captured);

      // clearKey 的等价动作：env 被撤销。
      delete process.env[KEY_ENV];
      const checked = await verifier.verify(DIGEST, SECTIONS);
      assert.equal(captured.length, 0, 'env 清除后 verifier 不得再发请求（旧 key 必须立即失效）');
      assert.deepEqual(checked, DIGEST);
    } finally {
      if (previous === undefined) delete process.env[KEY_ENV];
      else process.env[KEY_ENV] = previous;
    }
  });
});
