import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LlmExtractor } from '../src/units/llm-extractor.js';
import type { KbSection } from '../src/types.js';

const SECTION: KbSection = {
  uri: 'viking://kb/A.md',
  heading: '2.1 施法约束 [核心]',
  level: 2,
  text: '禁止在 CheckCastCond 里产生副作用。见 LogicSkillComp.cs:589-620。',
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('LlmExtractor：请求契约、JSON 解析、unverified', async () => {
  const requests: Array<{ url: string; body: string; auth: string | null }> = [];
  const extractor = new LlmExtractor({
    baseUrl: 'http://llm.local/v1/',
    model: 'test-model',
    apiKey: 'secret',
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      requests.push({ url, body: String(init?.body ?? ''), auth: headers.get('authorization') });
      return jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              type: 'rule',
              triggerWhen: '修改施放条件校验时',
              spikeSummary: '禁止在 CheckCastCond 里产生副作用',
              detail: 'CheckCastCond 只做校验，副作用会导致重复执行。见 LogicSkillComp.cs:589-620。',
              anchors: [{ kind: 'file', value: 'LogicSkillComp.cs:589-620' }],
            }),
          },
        }],
      });
    }) as typeof fetch,
  });
  const unit = await extractor.extract(SECTION);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, 'http://llm.local/v1/chat/completions');
  assert.equal(requests[0]?.auth, 'Bearer secret');
  assert.ok(requests[0]?.body.includes('test-model'));
  assert.ok(requests[0]?.body.includes('施法约束'));
  assert.equal(unit.type, 'rule');
  assert.equal(unit.triggerWhen, '修改施放条件校验时');
  assert.equal(unit.verificationState, 'unverified');
  assert.equal(unit.source.uri, 'viking://kb/A.md');
  assert.deepEqual(unit.anchors, [{ kind: 'file', value: 'LogicSkillComp.cs:589-620' }]);
});

test('LlmExtractor：非 2xx / 非法 JSON 抛错', async () => {
  const httpError = new LlmExtractor({
    baseUrl: 'http://llm.local/v1',
    model: 'm',
    apiKey: 'k',
    fetchImpl: (async () => jsonResponse({ error: { message: 'boom' } }, 502)) as typeof fetch,
  });
  await assert.rejects(() => httpError.extract(SECTION), /LLM HTTP 502/);

  const badJson = new LlmExtractor({
    baseUrl: 'http://llm.local/v1',
    model: 'm',
    apiKey: 'k',
    fetchImpl: (async () => jsonResponse({ choices: [{ message: { content: 'not json' } }] })) as typeof fetch,
  });
  await assert.rejects(() => badJson.extract(SECTION), /不是合法 JSON/);
});
