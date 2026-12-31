import { createHash } from 'node:crypto';
import { lookup } from '../kb/pointer.js';
import { parseCitation } from './citation-check.js';
import type { AnswerDigest, KbSection, SectionStore } from '../types.js';

/** 已完成 citation 校验的答案所依赖的 section 证据。 */
export interface AnswerEvidence {
  citation: string;
  hash: string;
}

/** section 正文的稳定证据摘要。 */
export function sectionEvidenceHash(section: Pick<KbSection, 'text'>): string {
  return createHash('sha256').update(section.text, 'utf8').digest('hex');
}

/** 收集答案点中的全部 citation，并要求每一条都能在当前 reader 中唯一定位。 */
export function collectAnswerEvidence(answer: AnswerDigest, reader: SectionStore): AnswerEvidence[] | null {
  if (answer.points.length === 0) return null;
  const citations = [...new Set([
    ...answer.citations,
    ...answer.points.flatMap((point) => point.citations),
  ])];
  if (citations.length === 0 || answer.points.some((point) => point.citations.length === 0)) return null;
  const evidence: AnswerEvidence[] = [];
  try {
    for (const citation of citations) {
      const reference = parseCitation(citation);
      if (!reference) return null;
      const section = lookup(reader, reference.uri, reference.heading);
      if (!section) return null;
      evidence.push({ citation, hash: sectionEvidenceHash(section) });
    }
  } catch {
    return null;
  }
  return evidence;
}

/** 逐次复核缓存项的 section 定位和正文 hash。reader 异常一律视为 stale。 */
export function verifyAnswerEvidence(evidence: readonly AnswerEvidence[], reader: SectionStore): boolean {
  if (evidence.length === 0) return false;
  try {
    for (const item of evidence) {
      const reference = parseCitation(item.citation);
      if (!reference) return false;
      const section = lookup(reader, reference.uri, reference.heading);
      if (!section || sectionEvidenceHash(section) !== item.hash) return false;
    }
    return true;
  } catch {
    return false;
  }
}
