import { randomUUID } from 'node:crypto';
import type { DshRuntime } from '../dsh/boot.js';
import { withTimeout } from './dsh-runtime.js';

interface SessionOptions {
  provider: string;
  model: string;
  reasoningEffort?: string;
  setup: (agentCtx: any) => Promise<void>;
  prompt: string;
  deadlineMs: number;
  log: (line: string) => void;
}

interface AgentHandle {
  agent: { followup(input: unknown): void; whenIdle(): Promise<void> };
  dispose?(): Promise<void>;
}

/** 只订阅当前 session 的最后一条非空 assistant 文本。超时创建的句柄由异步回调接管。 */
export async function runDshSession(runtime: DshRuntime, options: SessionOptions): Promise<string> {
  const { provider, model, reasoningEffort, setup, prompt, deadlineMs, log } = options;
  const remaining = () => Math.max(0, deadlineMs - Date.now());
  if (!remaining()) throw new Error('DSH agent create timeout');
  const agents = runtime.ctx.get('agents');
  if (!agents) throw new Error('DSH agents 服务不可用');
  const sessionId = randomUUID();
  let lastText = '';
  const off = runtime.ctx.on('session/event', (session: any, event: any) => {
    if (session?.id !== sessionId) return;
    if (event?.type !== 'assistant/message') return;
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
  let handle: AgentHandle | undefined;
  try {
    creating = Promise.resolve(agents.create({
      sessionId,
      agentOptions: { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
      setup,
    }));
    handle = await withTimeout(creating, remaining(), 'DSH agent create timeout');
    if (!remaining()) throw new Error('DSH agent answer timeout');
    handle.agent.followup({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } });
    await withTimeout(handle.agent.whenIdle(), remaining(), 'DSH agent answer timeout');
    // DSH 在 whenIdle 前后提交同一批事件，保留原有的收集窗口。
    await new Promise(resolve => setTimeout(resolve, Math.min(100, remaining())));
  } finally {
    try { if (typeof off === 'function') off(); } finally {
      if (handle) {
        // dispose 可能等待 agent 循环结束。预算耗尽后让已发起的清理继续，保留原始结果。
        const cleanup = release(handle);
        const budget = remaining();
        if (budget) {
          await withTimeout(cleanup, budget, 'DSH agent dispose timeout').catch(error => log(String(error)));
        }
      } else if (creating) {
        void creating.then(release, () => undefined);
      }
    }
  }
  if (!lastText.trim()) throw new Error('DSH agent 未返回 assistant 文本');
  return lastText;
}
