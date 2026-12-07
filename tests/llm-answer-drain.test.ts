/**
 * T3 热应用依赖的「在途答案排空」契约（`AnswerService.waitIdle`，`src/answer/service.ts`）。
 *
 * 热应用 `dispose(旧 answer)` 的顺序是 `waitIdle → dispose`，所以这里断言真实行为：
 * ① 无在途 → 立即 drained；② 有在途 → 等到结束；③ 超时 → `drained:false` 但**不取消**底层工作。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AnswerService } from '../src/answer/service.js';
import type { Answerer } from '../src/answer/types.js';
import type { AnswerDigest, GatewayRunner, KbSection, SearchResponse } from '../src/types.js';

const EMPTY: AnswerDigest = { points: [], citations: [], chars: 0, tokensEstimate: 0 };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 慢答案器：延迟后返回空答案（足够让 answer() 处于在途状态）。 */
function slowAnswerer(ms: number, onStart?: () => void): Answerer {
  return {
    async answer(): Promise<AnswerDigest> {
      onStart?.();
      await delay(ms);
      return EMPTY;
    },
  };
}

function fakeGateway(): GatewayRunner {
  return {
    async search(query: string): Promise<SearchResponse> {
      return {
        query,
        results: [{ uri: 'viking://resources/x', heading: 'H', rank: 1, score: 0.9, lexical: 0.5, snippet: '片段' }],
        latencyMs: 1,
        degraded: false,
      };
    },
  };
}

function makeService(answerer: Answerer): AnswerService {
  const sections = {
    getSections: (_uri: string): KbSection[] | null => null,
  };
  return new AnswerService({
    gateway: fakeGateway(),
    sections,
    fastAnswerer: answerer,
    deepAnswerer: slowAnswerer(0),
    mode: 'fast',
    citationCheck: 'off',
    answerability: 'off',
    log: () => undefined,
  });
}

describe('AnswerService.waitIdle：热应用排空契约', () => {
  it('无在途答案 → drained:true、inFlight:0', async () => {
    const service = makeService(slowAnswerer(1));
    const result = await service.waitIdle(1_000);
    assert.deepEqual(result, { drained: true, inFlight: 0 });
  });

  it('有在途答案 → 等到结束（drained:true），且答案本身正常返回', async () => {
    let started = false;
    const service = makeService(slowAnswerer(60, () => {
      started = true;
    }));
    const inFlight = service.answer('q');
    await delay(10);
    assert.equal(started, true, '在途请求应已开始');
    const drained = await service.waitIdle(2_000);
    assert.deepEqual(drained, { drained: true, inFlight: 0 });
    const result = await inFlight;
    assert.equal(result.query, 'q');
    assert.equal(result.degraded, true, 'fast 空答案 → 抽取式兜底（degraded）');
  });

  it('超时 → drained:false 且 inFlight 仍为 1（不取消底层工作）', async () => {
    const service = makeService(slowAnswerer(80));
    const inFlight = service.answer('q');
    await delay(10);
    const drained = await service.waitIdle(10);
    assert.equal(drained.drained, false);
    assert.equal(drained.inFlight, 1);
    await inFlight;
    // 底层工作完成后再次排空应成功。
    assert.deepEqual(await service.waitIdle(1_000), { drained: true, inFlight: 0 });
  });
});
