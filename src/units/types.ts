export type UnitType = 'rule' | 'skill' | 'fact';
export type UnitScope = 'project' | 'global';
export type UnitStatus = 'draft' | 'active' | 'rejected';

export interface UnitAnchor {
  kind: 'file' | 'symbol' | 'command';
  value: string;
  contentHash?: string;
}

export interface DraftUnit {
  type: UnitType;
  triggerWhen: string;
  anchors: UnitAnchor[];
  spikeSummary: string;
  detail: string;
  verificationState: 'unverified';
  source: { uri: string; heading: string };
}

export interface UnitRecord extends DraftUnit {
  id: string;
  project: string;
  scope: UnitScope;
  sourceHash: string;
  extractor: string;
  status: UnitStatus;
  createdAt: number;
  updatedAt: number;
}

export interface ExtractionStats {
  sections: number;
  created: number;
  updated: number;
  skipped: number;
  units: number;
  failed: Array<{ uri: string; heading: string; error: string }>;
}
