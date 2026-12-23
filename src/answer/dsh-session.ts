import { randomUUID } from 'node:crypto';
import type { DshRuntime } from '../dsh/boot.js';
import { withTimeout } from './dsh-runtime.js';
import { INPUT_LIMIT, type AgentHandle, type Conversation } from './dsh-continuity.js';

interface SessionOptions {
  provider: string;
  model: string;
  reasoningEffort?: string;
  setup: (agentCtx: any) => Promise<void>;
  prompt: string;
  deadlineMs: number;
  log: (line: string) => void;
  onContextLimit?: () => void;
}

/** 只订阅当前 session 的最后一条非空 assistant 文本。超时创建的句柄由异步回调接管。 */
export async function runDshSession(runtime: DshRuntime, options: SessionOptions, chat?: Conversation): Promise<string> {
  const { provider, model, reasoningEffort, setup, prompt, deadlineMs, log } = options;
  const remaining = () => Math.max(0, deadlineMs - Date.now());
  if (!remaining()) throw new Error('DSH agent create timeout');
  const agents = runtime.ctx.get('agents');
  if (!agents) throw new Error('DSH agents 服务不可用');
  const sessionId = chat?.sessionId ?? randomUUID();
  let lastText = '';
  let peakInput = 0;
  let occupied = 0;
  const off = runtime.ctx.on('session/event', (session: any, event: any) => {
    if (session?.id !== sessionId) return;
    if (event?.type !== 'assistant/message') return;
    // DSH 分开报告未缓存输入、缓存读取和写入。多步请求的输入包含历史，不能累加。
    const usage = event.data?.usage;
    if (usage && (chat || options.onContextLimit)) {
      const counts = [usage.inputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0];
      if (counts.every(n => Number.isSafeInteger(n) && n >= 0)) {
        const input = counts[0] + counts[1] + counts[2];
        peakInput = Math.max(peakInput, input);
        occupied = Math.max(occupied, input + (usage.outputTokens ?? 0));
      }
    }
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) return;
    let text = '';
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
    }
    if (text.trim()) lastText = text;
  });

  const release = async (handle: AgentHandle) => {
    try { await handle.dispose?.(); } catch (error) {
      log(`DSH agent dispose 失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  let creating: Promise<AgentHandle> | undefined;
  let handle = chat?.handle;
  if (chat) chat.handle = undefined;
  let retained = false;
  try {
    if (!handle) {
      creating = Promise.resolve(agents.create({
        sessionId,
        agentOptions: { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
        setup: chat ? async (ctx: unknown) => { await chat.tools.bind(setup, ctx); } : setup,
      }));
      handle = await withTimeout(creating, remaining(), 'DSH agent create timeout');
    }
    if (!remaining()) throw new Error('DSH agent answer timeout');
    const text = chat?.tokens
      ? '这是同一聊天的新问题。历史仅用于理解指代，按本轮规则和当前证据作答，不沿用之前的输出要求。\n' + prompt
      : prompt;
    handle.agent.followup({ content: [{ type: 'text', text }], source: { kind: 'user' } });
    await withTimeout(handle.agent.whenIdle(), remaining(), 'DSH agent answer timeout');
    // DSH 在 whenIdle 前后提交同一批事件，保留原有的收集窗口。
    await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining())));
    if (chat && lastText.trim() && remaining() > 0 && !chat.revision.aborted) {
      chat.tokens = occupied;
      chat.handle = handle;
      retained = true;
    }
  } finally {
    try { if (typeof off === 'function') off(); } finally {
      if (handle && !retained) {
        // dispose 可能等待 agent 循环结束。预算耗尽后让已发起的清理继续，保留原始结果。
        const cleanup = release(handle);
        const budget = remaining();
        if (budget) {
          await withTimeout(cleanup, budget, 'DSH agent dispose timeout').catch(error => log(String(error)));
        }
      } else if (!handle && creating) {
        void creating.then(release, () => undefined);
      }
    }
  }
  if (!lastText.trim()) throw new Error('DSH agent 未返回 assistant 文本');
  if (peakInput) {
    log(`workspace peak input tokens=${peakInput}`);
    if (peakInput > INPUT_LIMIT) options.onContextLimit?.();
  }
  return lastText;
}
