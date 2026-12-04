import type { KbSection } from '../types.js';
import type { DraftUnit, UnitAnchor, UnitType } from './types.js';
import type { UnitExtractor } from './pipeline.js';

/**
 * M0.2 的确定性 fallback 提取器：不做语义推断，只把 section 压缩成 draft unit。
 *
 * 真正“提纯”由 DSH/LLM extractor 负责；这个 fallback 用于先把 staging/幂等/审核链路跑通，
 * 产出的 unit 一律 verificationState=unverified，不能直接当已验证知识用。
 */

const ANCHOR_PATTERN = /\b[A-Za-z0-9_./-]+\.(?:cs|js|ts|mjs|py|lua|md|json|xml|prefab|asset)\b(?::\d+(?:-\d+)?)?/g;
const MAX_ANCHORS = 8;
const DETAIL_LIMIT = 800;
const SUMMARY_LIMIT = 80;

export class RuleExtractor implements UnitExtractor {
  readonly name = 'rule-v1';

  extract(section: KbSection): DraftUnit {
    return ruleExtract(section);
  }
}

export function ruleExtract(section: KbSection): DraftUnit {
  const text = stripMarkdown(section.text);
  return {
    type: inferType(section.heading),
    triggerWhen: section.heading,
    anchors: extractAnchors(`${section.heading}\n${section.text}`),
    spikeSummary: firstSentence(text, section.heading),
    detail: `${section.heading}\n\n${text.slice(0, DETAIL_LIMIT)}`.trim(),
    verificationState: 'unverified',
    source: { uri: section.uri, heading: section.heading },
  };
}

function inferType(heading: string): UnitType {
  if (/约束|禁止|必须|红线|坑|注意/.test(heading)) return 'rule';
  if (/流程|链路|框架|步骤|主链|操作/.test(heading)) return 'skill';
  return 'fact';
}

function extractAnchors(text: string): UnitAnchor[] {
  const seen = new Set<string>();
  const anchors: UnitAnchor[] = [];
  for (const match of text.matchAll(ANCHOR_PATTERN)) {
    const value = match[0];
    if (seen.has(value)) continue;
    seen.add(value);
    anchors.push({ kind: 'file', value });
    if (anchors.length >= MAX_ANCHORS) break;
  }
  return anchors;
}

function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/[|*_#>~-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstSentence(text: string, fallback: string): string {
  if (!text) return fallback.slice(0, SUMMARY_LIMIT);
  const sentence = text.split(/[。！？!?]/)[0]?.trim() || fallback;
  return sentence.length > SUMMARY_LIMIT ? `${sentence.slice(0, SUMMARY_LIMIT - 1)}…` : sentence;
}
