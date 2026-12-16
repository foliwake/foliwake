// What recovery finds for a branch operation whose worker is gone, after the branch manager's own
// recovery settled its interrupted intents. It never runs the operation again.
import type { DatabaseSync } from 'node:sqlite';

import type { DeletionEvidence } from '../../branches/deletion.js';
import type { PublishIntent } from '../../publish/db.js';
import type { Scrub } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { engineError } from './engine-errors.js';
import type { Step } from './schemas.js';
import type { LinkKind, Outcome } from './table.js';

const UNKNOWN = { code: 'COMMIT_UNKNOWN', category: 'unavailable', retryable: true, message: 'Whether this branch change committed is not known yet; run recovery again.' } as const;

/** The branch as it is now (null: it has no preview record at all): which deletion retired it, its sequence. */
export type ResolveBranch = (branch: string) => Promise<{ retiredBy: string | null; sequence: number | null; sequenceLog: ReadonlyArray<{ operation: string }> } | null>;

const EMPTY = { label: null, code: null, message: null, generation: null, selection: null, codeRelease: null, sourceRevision: null, host: null, hostNote: null, releasedHost: null, previewUrl: null, siteBranchUrl: null, prepared: null };

interface BranchRow {
  state: string;
  code: string | null;
  message: string | null;
  intent: { branch?: string; label?: string; target?: { generation?: number; selection?: string; code_release?: string; source_revision?: string | null } };
}

function branchRow(db: DatabaseSync, id: string): BranchRow | null {
  const row = db.prepare('SELECT state, error_code, message, intent FROM branch_operations WHERE operation_id = ?').get(id);
  if (!row) return null;
  // The branch manager's own JSON (src/branches/db.ts); only these fields are read.
  return { state: String(row.state), code: typeof row.error_code === 'string' ? row.error_code : null, message: typeof row.message === 'string' ? row.message : null, intent: JSON.parse(String(row.intent)) as BranchRow['intent'] };
}

const INTERRUPTED: Outcome = { state: 'failed', error: engineError('BRANCH_INTERRUPTED', 'Interrupted before this deletion was confirmed; it did not delete the branch. Run the delete again.') };

function evidenceOf(ref: string): DeletionEvidence | null {
  try {
    const value = JSON.parse(ref) as Partial<DeletionEvidence> | null;
    return value && typeof value.branch === 'string' && typeof value.retirement === 'string' && value.before ? (value as DeletionEvidence) : null;
  } catch {
    return null;
  }
}

type RevivalBase = { retired_by?: string; sequence_log?: ReadonlyArray<{ operation: string }> };

/** Whether a later revival started from a ref this deletion wrote (its intent's base says so). */
function revivedFrom(db: DatabaseSync, branch: string, wrote: (base: RevivalBase) => boolean): boolean {
  for (const row of db.prepare('SELECT intent FROM branch_operations').all()) {
    const intent = JSON.parse(String(row.intent)) as { branch?: string; base?: RevivalBase };
    if (intent.branch === branch && intent.base && wrote(intent.base)) return true;
  }
  return false;
}

const inLog = (log: ReadonlyArray<{ operation: string }> | undefined, operation: string): boolean => Boolean(log?.some((entry) => entry.operation === operation));

/**
 * A deletion, from the evidence it linked before its first store write (deletion.ts): only its own
 * retirement counts — the ref still carrying it, or a revival that started from it. A branch
 * retired by another request, or a refusal that was never recorded, is not this deletion's success.
 */
async function deletionVerdict(db: DatabaseSync, ref: string, resolveBranch: ResolveBranch): Promise<Outcome> {
  const evidence = evidenceOf(ref);
  if (!evidence) return INTERRUPTED;
  const now = await resolveBranch(evidence.branch);
  const result = { ...EMPTY, branch: evidence.branch };
  if (!evidence.before.retired) {
    if (now?.retiredBy === evidence.retirement || revivedFrom(db, evidence.branch, (base) => base.retired_by === evidence.retirement)) return { state: 'succeeded', result: { ...result, state: 'done' } };
    return INTERRUPTED;
  }
  // Already deleted when it read the branch: a no-op, unless it had a newer sequence to record.
  // That write is this request's only when the ref's sequence log names it (or a revival kept that log).
  const toRecord = evidence.sequence !== null && (evidence.before.sequence === null || evidence.sequence > evidence.before.sequence);
  if (!toRecord || inLog(now?.sequenceLog, evidence.retirement) || revivedFrom(db, evidence.branch, (base) => inLog(base.sequence_log, evidence.retirement))) return { state: 'succeeded', result: { ...result, state: 'noop' } };
  return INTERRUPTED;
}

/** Whether these links belong to a branch operation. */
export const isBranchWork = (links: ReadonlyArray<{ kind: LinkKind }>): boolean => links.some((link) => link.kind === 'branch' || link.kind === 'branch-delete');

export async function branchVerdict({ links, db, loadIntent, scrub, steps, resolveBranch }: { links: ReadonlyArray<{ kind: LinkKind; ref: string }>; db: DatabaseSync; loadIntent: (id: string) => PublishIntent | null; scrub: Scrub; steps?: readonly Step[] | undefined; resolveBranch: ResolveBranch }): Promise<Outcome> {
  const deletion = links.find((link) => link.kind === 'branch-delete');
  if (deletion) return deletionVerdict(db, deletion.ref, resolveBranch);
  const prepared = links.some((link) => link.kind === 'intent' && loadIntent(link.ref)?.state === 'done');
  const planned = steps?.some((step) => step.name === 'prepare') ? [{ name: 'prepare', state: prepared ? 'succeeded' : 'failed' } as const] : [];
  const link = links.filter((candidate) => candidate.kind === 'branch').at(-1);
  const row = link ? branchRow(db, link.ref) : null;
  if (!row) return { state: 'failed', error: engineError(prepared ? 'BRANCH_NOT_SELECTED' : 'NOT_STARTED', prepared ? 'The code was prepared; the branch was not changed. Run the update again.' : 'The operation stopped before it changed anything.'), steps: [...planned, { name: 'select', state: 'failed' }] };
  const target = row.intent.target ?? {};
  const result = {
    ...EMPTY,
    branch: row.intent.branch ?? '',
    label: row.intent.label ?? null,
    state: row.state,
    code: row.code,
    message: row.message && messageScrub(scrub)(row.message),
    generation: target.generation ?? null,
    selection: target.selection ?? null,
    codeRelease: target.code_release ?? null,
    sourceRevision: target.source_revision ? scrub(target.source_revision) : null,
  };
  if (row.state === 'done' || row.state === 'noop') return { state: 'succeeded', result, steps: [...planned, { name: 'select', state: 'succeeded' }] };
  if (row.state === 'failed') return { state: 'failed', result, error: engineError(row.code ?? 'BRANCH_FAILED', result.message ?? 'The branch was not changed.'), steps: [...planned, { name: 'select', state: 'failed' }] };
  return { state: 'unknown', result, error: UNKNOWN, steps: [...planned, { name: 'select', state: 'running' }] };
}
