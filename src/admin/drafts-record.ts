// The setup draft record (drafts.ts): its schema, the stored check and operation shapes, the
// revision digest, the connection fields a check tests, and how a stored operation really stands.

import { createHash } from 'node:crypto';

import { type JsonObject, isObject } from './config-file.js';
import type { InitializeResult } from './initialize.js';
import type { Job, Operations } from './operations.js';

export const DRAFT_SCHEMA = 'admin-setup-draft/1';
export const DRAFT_ID = /^dr_[0-9a-f]{32}$/;
export const DRAFT_STAGES = ['website', 'content', 'frontend', 'hosting', 'preview'] as const;
export type DraftStage = (typeof DRAFT_STAGES)[number];

export type CheckKey = 'repository' | 'storage-access' | `source:${string}`;

/** A stored check result, labelled with the digest of the connection fields it tested. */
export interface StoredCheck {
  ok: boolean;
  checkedAt: string;
  settingsDigest: string;
  message: string;
  target?: string;
  code?: string | null;
  items?: Array<{ name: string; ok: boolean; message: string }>;
}

export type OperationKind = `check:${string}` | 'preview' | 'initialize';

export interface StoredOperation {
  kind: OperationKind;
  startedAt: string;
  /** The admin process that runs it (random per start). Another instance's operation was interrupted. */
  instance: string;
  pid: number;
  siteId?: string;
  jobId?: string;
}

export interface LastOperation {
  kind: OperationKind | 'finalize';
  startedAt: string;
  finishedAt: string | null;
  outcome: 'succeeded' | 'failed' | 'interrupted';
  code: string | null;
  message: string;
}

export interface DraftRecord {
  schema: typeof DRAFT_SCHEMA;
  id: string;
  createdAt: string;
  updatedAt: string;
  /** The website name typed in setup (the configuration has no display name; it labels the draft). */
  name: string;
  stage: DraftStage;
  /** The incomplete site entry, in the configuration's own shape. */
  site: JsonObject;
  checks: Record<string, StoredCheck>;
  operation: StoredOperation | null;
  lastOperation: LastOperation | null;
  finalized: { siteId: string; configRevision: string; at: string; nextSteps: string[]; recovered?: boolean } | null;
  storage: { state: InitializeResult['state']; at: string; siteRelease: string | null } | null;
}

/** What the API returns for a draft. */
export interface DraftView extends Omit<DraftRecord, 'operation'> {
  revision: string;
  operation: { kind: OperationKind; startedAt: string; siteId?: string; jobId?: string; state: 'running' } | null;
}

// Canonical content: sorted keys, plain JSON numbers (settings may hold non-integers).
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(',')}}`;
  return JSON.stringify(value ?? null);
}
const digest = (value: unknown): string => `sha256:${createHash('sha256').update(stableJson(value)).digest('hex')}`;
export const draftRevision = (record: DraftRecord): string => digest({ ...record, revision: undefined });

/** The connection fields a check tests (its result is kept only while they are unchanged). */
export function connectionOf(site: JsonObject, key: string): unknown {
  if (key === 'repository') {
    const code = isObject(site.code) ? site.code : {};
    return { root: code.root ?? null, repository: code.repository ?? null };
  }
  if (key === 'storage-access')
    return { id: site.id ?? null, storage: site.storage ?? null, stateDir: site.stateDir ?? null };
  const sourceId = key.slice('source:'.length);
  const source = Array.isArray(site.sources) ? site.sources.find((s) => isObject(s) && s.id === sourceId) : undefined;
  if (!isObject(source)) return undefined;
  return {
    plugin: source.plugin ?? null,
    settings: source.settings ?? null,
    credentials: source.credentials ?? null,
    enabled: source.enabled ?? true,
  };
}
export const connectionDigest = (site: JsonObject, key: string): string | null => {
  const fields = connectionOf(site, key);
  return fields === undefined ? null : digest(fields);
};

function jobOf(operations: Operations, op: StoredOperation): Job | null {
  if (op.kind !== 'preview' || !op.siteId || !op.jobId) return null;
  try {
    return operations.get(op.siteId, op.jobId);
  } catch {
    return null;
  }
}

/** The stored operation as it really stands: still running here, finished (a preview job), or interrupted. */
export function settledOperation(
  record: DraftRecord,
  instance: string,
  operations: Operations,
): { operation: StoredOperation | null; last: LastOperation | null } {
  const op = record.operation;
  if (!op) return { operation: null, last: record.lastOperation };
  if (op.instance !== instance) {
    return {
      operation: null,
      last: {
        kind: op.kind,
        startedAt: op.startedAt,
        finishedAt: null,
        outcome: 'interrupted',
        code: 'OPERATION_INTERRUPTED',
        message:
          'The admin process stopped while this was running, so its outcome is unknown. Nothing is assumed to have succeeded; run it again.',
      },
    };
  }
  if (op.kind === 'preview') {
    const job = jobOf(operations, op);
    if (job && job.state === 'running') return { operation: op, last: record.lastOperation };
    return {
      operation: null,
      last: job
        ? {
            kind: 'preview',
            startedAt: op.startedAt,
            finishedAt: job.finishedAt,
            outcome: job.state === 'succeeded' ? 'succeeded' : 'failed',
            code: job.code,
            message: job.message,
          }
        : {
            kind: 'preview',
            startedAt: op.startedAt,
            finishedAt: null,
            outcome: 'interrupted',
            code: 'OPERATION_UNKNOWN',
            message: 'The preview operation is no longer known to this admin process; check the site’s preview state.',
          },
    };
  }
  return { operation: op, last: record.lastOperation };
}
