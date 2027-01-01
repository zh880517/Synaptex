import { randomUUID } from 'node:crypto';
import { withTimeout } from './dsh-runtime.js';
import { verifyEvidence } from './workspace-cache.js';
import type { WorkspaceDshInput } from './types.js';

export const INPUT_LIMIT = 400_000;
const IDLE_MS = 10 * 60_000;
const MAX_IDLE = 8;
type Scope = NonNullable<WorkspaceDshInput['continuity']>;
type Setup = (ctx: any) => Promise<void>;
type Tool = { name: string; execute: (...args: any[]) => unknown };

export interface AgentHandle {
  agent: { followup(input: unknown): void; whenIdle(): Promise<void> };
  dispose?(): Promise<void>;
}

/** 同一 agent 的工具声明固定，每轮替换执行函数，避免复用旧索引、预算、缓存与截止时间。 */
class TurnTools {
  private readonly calls = new Map<string, Tool['execute']>();

  async bind(setup: Setup, ctx?: any) {
    const next = new Map<string, Tool['execute']>();
    const getAll = () => {
      const tools = ctx?.tools;
      if (typeof tools?.getAll === 'function') return tools.getAll();
      return [];
    };
    await setup({ tools: {
      register: (tool: Tool) => {
        const name = tool.name;
        next.set(name, tool.execute);
        ctx?.tools.register({ ...tool, execute: (...args: any[]) => this.calls.get(name)!(...args) });
      },
      getAll,
      restrict: (filter: unknown) => ctx.tools.restrict(filter),
    } });
    if (!ctx && (next.size !== this.calls.size || [...next.keys()].some(name => !this.calls.has(name)))) return false;
    this.calls.clear();
    for (const [name, execute] of next) this.calls.set(name, execute);
    return true;
  }
}

export class Conversation {
  readonly sessionId = randomUUID();
  readonly tools = new TurnTools();
  handle?: AgentHandle;
  tokens = 0;
  readonly checks: Scope['evidence']['checks'] = [];
  readonly topics = new Set<string>();
  constructor(readonly revision: AbortSignal) {}
}

interface Idle {
  chat: Conversation;
  detach(): void;
  release(): Promise<void>;
}

/** 只保留空闲会话。并发同范围请求独立执行，不能向忙碌的 agent 追加消息。 */
export class WorkspaceConversations {
  private readonly idle = new Map<string, Idle>();
  private readonly busy = new Set<string>();
  private closed = false;

  async run<T>(input: WorkspaceDshInput, setup: Setup, prompt: string, deadline: number,
    log: (message: string) => void, invoke: (chat?: Conversation) => Promise<T>): Promise<T> {
    const scope = input.continuity;
    if (!scope || this.closed || this.busy.has(scope.key)) return invoke();
    const { key, revision, evidence } = scope;
    this.busy.add(key);
    const previous = this.idle.get(key);
    previous?.detach();
    let current: Conversation | undefined;
    let ownershipTransferred = false;
    try {
      const topics = input.seeds.slice(0, 5).map(seed => seed.uri);
      let chat = previous?.chat;
      if (chat) {
        const budget = Math.min(10_000, Math.floor((deadline - Date.now()) / 4));
        const history = chat;
        const related = scope.followup || topics.some(uri => history.topics.has(uri));
        // 新提示词按 UTF-8 字节数保守预留，不能把各步重复的历史输入累加。
        let reason = '';
        if (chat.revision !== revision || revision.aborted) reason = 'revision';
        else if (!related) reason = 'topic';
        else if (chat.tokens + Buffer.byteLength(prompt) > INPUT_LIMIT) reason = 'tokens';
        else if (budget <= 0 || !await withTimeout(verifyEvidence(chat.checks, revision, Date.now() + budget),
          budget, 'history check timeout').catch(() => false)) reason = 'evidence';
        else if (!await chat.tools.bind(setup).catch(() => false)) reason = 'tools';
        if (reason) {
          log('workspace conversation discarded ' + reason);
          void previous!.release();
          chat = undefined;
        }
      }
      if (this.closed || revision.aborted || Date.now() >= deadline) {
        if (chat) void previous!.release();
        throw new Error('工作区会话已失效或超时');
      }
      current = chat ?? new Conversation(revision);
      log(chat ? 'workspace conversation resumed' : 'workspace conversation started');
      const result = await invoke(current);
      if (current.handle) {
        // 后续答案可能引用更早的代码证据，二级缓存也必须复核这些依赖。
        evidence.checks.unshift(...current.checks);
        current.checks.splice(0, current.checks.length, ...evidence.checks);
        for (const uri of topics) current.topics.add(uri);
        // 失败的补查阻止答案缓存。已结束的工具不占用下轮预算，后续可在原会话重试。
        ownershipTransferred = true;
        this.park(key, current, log, evidence.settled);
      }
      return result;
    } finally {
      // invoke 可能在 park 前抛异常。此时 previous 已 detach，必须释放当前 agent，
      // 否则它既不在 idle 也不会在 dispose() 时被回收。
      if (!ownershipTransferred && current?.handle) {
        try { await current.handle.dispose?.(); } catch { log('workspace conversation dispose failed'); }
      }
      this.busy.delete(key);
    }
  }

  private park(key: string, chat: Conversation, log: (line: string) => void, complete: boolean) {
    const release = async () => {
      try { await chat.handle?.dispose?.(); } catch { log('workspace conversation dispose failed'); }
    };
    if (!complete || this.closed || chat.revision.aborted || chat.checks.length > 32
      || !chat.tokens || chat.tokens > INPUT_LIMIT) {
      log('workspace conversation discarded ' + (!complete ? 'pending' : chat.checks.length > 32 ? 'checks' : 'limit'));
      void release();
      return;
    }
    const expire = () => {
      entry.detach();
      void release();
    };
    const timer = setTimeout(expire, IDLE_MS).unref();
    const entry: Idle = { chat, release, detach: () => {
      this.idle.delete(key);
      clearTimeout(timer);
      chat.revision.removeEventListener('abort', expire);
    } };
    chat.revision.addEventListener('abort', expire, { once: true });
    this.idle.set(key, entry);
    if (this.idle.size > MAX_IDLE) {
      const oldest = this.idle.values().next().value!;
      oldest.detach();
      void oldest.release();
    }
  }

  async dispose() {
    this.closed = true;
    await Promise.all([...this.idle.values()].map(entry => {
      entry.detach();
      return entry.release();
    }));
  }
}
