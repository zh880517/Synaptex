import type { AnswerDigest } from '../types.js';
import type { AnswerSection } from './distill.js';

export interface Answerer {
  answer(query: string, sections: readonly AnswerSection[]): Promise<AnswerDigest>;
  dispose?(): Promise<void>;
}
