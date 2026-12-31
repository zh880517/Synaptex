import { createHash } from 'node:crypto';
import type { CodeGraphBackend, ToolOutcome } from '../workspace/codegraph.js';
import type { GrepBackend } from '../workspace/grep.js';

const TTL = 5 * 60_000;
const LIMIT = 64;

/** 只折叠问句外壳。保留标识符大小写、数字、运算符、否定、顺序和输出要求。 */
export function equivalentQuestion(query: string): string {
  const text = query.trim();
  if (!/[\p{Script=Han}]/u.test(text) || /[\r\n"“”'‘’「」\x60]/.test(text)) return text;
  return text.replace(/^(?:请问一下|请问|我想知道)[，, ]*/u, '')
    .replace(/^(?:怎么样才能|怎样才能|怎么才能)/u, '如何才能')
    .replace(/^(?:怎么|怎样)(?=[\p{Script=Han}])/u, '如何')
    .replace(/^什么时候/u, '何时')
    .replace(/^为何/u, '为什么')
    .replace(/(?<=[\p{Script=Han} ])(?:怎么|怎样)(配置|计算|使用|设置|同步|处理|获取|触发)/gu, '如何$1')
    .replace(/(?<=[\p{Script=Han}])[？?]$/u, '');
}

type Check = (deadline: number) => Promise<boolean>;
/** 复核大工作区内的多次只读调用，限制并发，任一结果有变化就不再发新请求。 */
export async function verifyEvidence(checks: readonly Check[], revision: AbortSignal, deadline: number) {
  let next = 0;
  let valid = true;
  async function worker() {
    while (valid && next < checks.length) {
      const check = checks[next++]!;
      if (revision.aborted || Date.now() >= deadline || !await check(deadline).catch(() => false)) valid = false;
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, checks.length) }, worker));
  return valid && !revision.aborted;
}
type Entry = { text: string; expires: number; checks: Check[] };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

/** 只保存只读调用及返回值摘要，复核时沿用原工作区、后端和参数校验。 */
export class AnswerEvidence {
  readonly checks: Check[] = [];
  incomplete = false;
  private pending = 0;
  private readCode = false;

  get settled() { return !this.pending; }

  complete(useProjectCode: boolean) {
    return !this.incomplete && !this.pending && (!useProjectCode || this.readCode);
  }

  private async capture(run: (deadline?: number) => Promise<ToolOutcome>, read: boolean, deadline?: number) {
    this.pending++;
    try {
      const result = await run(deadline);
      if (!result.ok) this.incomplete = true;
      else {
        this.readCode ||= read;
        const expected = digest(result.text);
        this.checks.push(async end => {
          const current = await run(end);
          return current.ok && digest(current.text) === expected;
        });
      }
      return result;
    } catch (error) {
      // 后端异常仍交给上层处理，但当前证据不可复用，且 pending 必须归零。
      this.incomplete = true;
      throw error;
    } finally {
      this.pending--;
    }
  }

  graph(backend: CodeGraphBackend): CodeGraphBackend {
    return {
      search: (root, input) => this.capture(() => backend.search(root, input), false),
      read: (root, input) => this.capture(() => backend.read(root, input), true),
    };
  }

  grep(backend: GrepBackend): GrepBackend {
    return { grep: (root, input, end) => this.capture(deadline => backend.grep(root, input, deadline), true, end) };
  }
}

/** 每个回答服务独立持有；索引换代后旧快照和答案一同回收。 */
export class WorkspaceAnswerCache {
  private readonly revisions = new WeakMap<AbortSignal, Map<string, Entry>>();

  constructor(private readonly now: () => number) {}

  async get(revision: AbortSignal, key: string, deadline: number): Promise<string | undefined> {
    const entries = this.revisions.get(revision);
    const entry = entries?.get(key);
    if (!entries || !entry) return;
    if (entry.expires <= this.now()) {
      entries.delete(key);
      return;
    }
    if (!await verifyEvidence(entry.checks, revision, deadline)) return;
    if (revision.aborted || entries.get(key) !== entry || entry.expires <= this.now()) return;
    entries.delete(key);
    entries.set(key, entry);
    return entry.text;
  }

  put(revision: AbortSignal, key: string, text: string, evidence: AnswerEvidence) {
    if (revision.aborted) return;
    const entries = this.revisions.get(revision) ?? new Map<string, Entry>();
    this.revisions.set(revision, entries);
    entries.delete(key);
    entries.set(key, { text, expires: this.now() + TTL, checks: evidence.checks });
    if (entries.size > LIMIT) entries.delete(entries.keys().next().value!);
  }
}
