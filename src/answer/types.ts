import type { AnswerDigest, SearchContext } from '../types.js';
import type { AnswerSection } from './distill.js';

export interface Answerer {
  /** context 用于 deep 模式的 knowledge_search：同一请求的检索项目/范围保持一致。 */
  answer(
    query: string,
    sections: readonly AnswerSection[],
    context?: SearchContext,
  ): Promise<AnswerDigest>;
  dispose?(): Promise<void>;
}
