/**
 * T3 思考强度落到 `agentOptions` 的行为断言（`DshAnswerer`）。
 *
 * 不起 DSH：把 `DshAnswerer` 的私有 `runtime` 换成假 runtime（`ctx.get('agents')` + `ctx.on`），
 * 断言 `agents.create()` 实参里的 `agentOptions`：
 * ① 显式档位原样进入；② `auto`/缺省**没有** `reasoningEffort` 键（spec §4.1-3、D-5）。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DshAnswerer } from '../src/answer/dsh-answerer.js';
import type { AnswerSection } from '../src/answer/distill.js';

const SECTIONS: AnswerSection[] = [{ uri: 'viking://resources/x', heading: 'H', text: '正文' }];
const ANSWER_JSON = JSON.stringify({ answerable: false, points: [] });

interface Captured {
  agentOptions: Record<string, unknown>;
}

/** 假 DSH runtime：create 时把 agentOptions 记下来，并同步回一条 assistant 文本。 */
function fakeRuntime(captured: Captured): unknown {
  let emit: ((session: { id: string }, event: unknown) => void) | undefined;
  return {
    ctx: {
      get: () => ({
        async create(options: { sessionId: string; agentOptions: Record<string, unknown> }) {
          captured.agentOptions = options.agentOptions;
          emit?.({ id: options.sessionId }, {
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: ANSWER_JSON }] } },
          });
          return {
            agent: {
              followup: () => undefined,
              async whenIdle() {
                return undefined;
              },
            },
            async dispose() {
              return undefined;
            },
          };
        },
      }),
      on: (_event: string, listener: (session: { id: string }, event: unknown) => void) => {
        emit = listener;
        return () => {
          emit = undefined;
        };
      },
    },
    async dispose() {
      return undefined;
    },
  };
}

async function runWith(options: { reasoningEffort?: string; profileDir?: string }): Promise<Captured> {
  const captured: Captured = { agentOptions: {} };
  const answerer = new DshAnswerer({
    provider: 'litllm',
    model: 'deepseek-flash',
    useTools: false,
    log: () => undefined,
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
    ...(options.profileDir === undefined ? {} : { profileDir: options.profileDir }),
  });
  // 只替换 runtime，避免 bootDsh（测试不启动 DSH）。
  (answerer as unknown as { runtime: unknown }).runtime = fakeRuntime(captured);
  const digest = await answerer.answer('问题', SECTIONS);
  assert.equal(digest.points.length, 0, 'answerable=false 应得空答案');
  return captured;
}

describe('DshAnswerer：reasoningEffort → agentOptions', () => {
  it('显式档位原样进入 agentOptions（provider/model 同时正确）', async () => {
    const captured = await runWith({ reasoningEffort: 'high' });
    assert.deepEqual(captured.agentOptions, {
      provider: 'litllm',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    });
  });

  it('off 也是显式档位（显式传给适配器，由它转成"不发送 reasoning 参数"）', async () => {
    const captured = await runWith({ reasoningEffort: 'off' });
    assert.equal(captured.agentOptions.reasoningEffort, 'off');
  });

  it("auto 不写入 agentOptions（省略键，交适配器默认）", async () => {
    const captured = await runWith({ reasoningEffort: 'auto' });
    assert.equal('reasoningEffort' in captured.agentOptions, false);
    assert.deepEqual(captured.agentOptions, { provider: 'litllm', model: 'deepseek-flash' });
  });

  it('缺省（不传）等同于 auto：不写入 agentOptions', async () => {
    const captured = await runWith({});
    assert.equal('reasoningEffort' in captured.agentOptions, false);
  });

  it('profileDir 被构造期保存（供 bootDsh 用运行时 profile）', () => {
    const answerer = new DshAnswerer({ profileDir: 'D:\\fake\\dsh-profile' });
    const stored = answerer as unknown as { profileDir?: string };
    assert.equal(stored.profileDir, 'D:\\fake\\dsh-profile');
  });
});
