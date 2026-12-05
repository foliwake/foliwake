// API types: setup drafts. Re-exported by ../types.ts.

import type { RestartRequirement } from './addresses';
import type { RawSiteConfig } from './project';

// ---- Worker B: drafts (src/admin/drafts.ts, src/admin/initialize.ts, src/sites/site-id.ts)

/** `GET /api/site-id-rules`: the server's site-ID rules (help text and hints; the server stays authoritative). */
export interface SiteIdRules {
  /** RegExp source of the loader's SITE_ID pattern. */
  pattern: string;
  minLength: number;
  maxLength: number;
  /** With installation addresses: the limit for keeping generated branch preview hosts. */
  managedMaxLength?: number;
  managedPattern?: string;
  /** The server creates its sites: the stricter rule of `sites.create` (starts with a letter, single hyphens). */
  created?: true;
  /** The rules in one line, for the hint under the field (absent from an older server). */
  summary?: string;
  rules: string[];
}

export type DraftStage = 'website' | 'content' | 'frontend' | 'hosting' | 'preview';

/** A stored check of a draft, labelled with the digest of the connection fields it tested. */
export interface DraftCheck {
  ok: boolean;
  checkedAt: string;
  settingsDigest: string;
  message: string;
  target?: string;
  code?: string | null;
  items?: { name: string; ok: boolean; message: string }[];
}

export interface DraftOperation {
  kind: string;
  startedAt: string;
  siteId?: string;
  jobId?: string;
  state: 'running';
}

export interface DraftLastOperation {
  kind: string;
  startedAt: string;
  finishedAt: string | null;
  /** `interrupted`: the admin process stopped while it ran; its outcome is unknown. */
  outcome: 'succeeded' | 'failed' | 'interrupted';
  code: string | null;
  message: string;
}

/** `GET /api/drafts/:id` (schema `admin-setup-draft/1`). */
export interface DraftView {
  schema: 'admin-setup-draft/1';
  id: string;
  revision: string;
  createdAt: string;
  updatedAt: string;
  name: string;
  stage: DraftStage;
  /** The incomplete site entry (configuration shape; credential fields hold variable NAMES only). */
  site: Partial<RawSiteConfig> & Record<string, unknown>;
  /** Keys: `source:<id>`, `repository`, `storage-access`. */
  checks: Record<string, DraftCheck>;
  operation: DraftOperation | null;
  lastOperation: DraftLastOperation | null;
  finalized: { siteId: string; configRevision: string; at: string; nextSteps: string[]; recovered?: boolean } | null;
  storage: { state: 'initialized' | 'already-initialized'; at: string; siteRelease: string | null } | null;
}

export interface DraftSummary {
  id: string;
  name: string;
  stage: DraftStage;
  createdAt: string;
  updatedAt: string;
  revision: string;
  siteId: string | null;
  finalized: DraftView['finalized'];
  operation: DraftOperation | null;
  lastOperation: DraftLastOperation | null;
}

export interface DraftCheckResponse {
  check: DraftCheck & { stale: boolean };
  draft: DraftView;
}

export interface DraftFinalizeResponse {
  draft: DraftView;
  result: NonNullable<DraftView['finalized']> & { restart?: RestartRequirement[] };
  repeated: boolean;
}

/** `POST /api/sites/:id/initialize` ("Prepare storage": `foliwake init` without bucket creation). */
export interface InitializeResult {
  state: 'initialized' | 'already-initialized';
  site: string;
  generation: number | null;
  siteRelease: string | null;
  codeRelease: string | null;
  sourceRevision: string | null;
  livePages: 0;
  message: string;
}
// ---- end Worker B
