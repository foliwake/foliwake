// What the branch manager's writes take and give beside a selection result:
// the request of `branch update`, the result of `branch delete`, test hooks.
import type { DatabaseSync } from 'node:sqlite';

import type { BranchLabel } from '@foliwake/release-formats/branches';

import type { CodeReleaseId, OperationId } from '../publish/records.js';
import type { BranchIntent } from './db.js';
import type { DeletionEvidence } from './deletion.js';
import type { BranchErrorCode } from './index.js';

/** Test hooks; each receives a structured clone of the intent. A throw simulates a crash. */
export interface BranchHooks {
  afterIntent?: (intent: BranchIntent) => unknown;
  beforeCas?: (intent: BranchIntent) => unknown;
  afterCas?: (intent: BranchIntent) => unknown;
}

export interface SelectRequest {
  branch?: unknown;
  codeRelease?: unknown;
  sourceRevision?: unknown;
  requestedBy?: string | null;
  /**
   * Deployment ordering (positive safe integer, e.g. the CI run id): refused
   * as BRANCH_SUPERSEDED when the branch already carries a higher sequence
   * (or the same one for another target). Omitted: no ordering (manual use).
   */
  sequence?: unknown;
  /** The selection the caller saw (sel_…; null: no preview): another one is refused as BRANCH_CONFLICT. */
  expectSelection?: string | null;
}

/** Request of `branch delete`; `sequence` and `expectSelection` as in SelectRequest. */
export interface RemoveRequest {
  branch?: unknown;
  requestedBy?: string | null;
  sequence?: unknown;
  expectSelection?: string | null;
  /**
   * Runs after every check and before the first store write, on the state database in one
   * transaction, with what the deletion is about to do (deletion.ts); a throw stops it unwritten.
   */
  begin?: ((db: DatabaseSync, evidence: DeletionEvidence) => void) | null;
  /**
   * The operations whose entries a ref's `sequence_log` must keep (their recovery may still read
   * them), read under the lock; the log drops only other entries when it is over its size.
   */
  retain?: ((db: DatabaseSync) => ReadonlySet<string>) | null;
}

/**
 * Why the branch is not what the caller saw, or null. `ref`: the ref read before the write, whose
 * CAS token the write is conditional on, so the expectation holds until the commit.
 */
export function expectationProblem(branch: string, ref: { selection: string; retired?: unknown } | null, expected: string | null | undefined): string | null {
  const seen = ref && !ref.retired ? ref.selection : null;
  return expected === undefined || seen === expected ? null : `Branch ${branch} previews ${seen ?? 'nothing'}, not ${expected ?? 'nothing'} as expected: it changed since you looked. Nothing was changed.`;
}

/** Result of `branch delete`. */
export interface BranchDeleteResult {
  operationId: OperationId | null;
  branch: unknown;
  label: BranchLabel | null;
  state: 'done' | 'noop' | 'failed';
  code?: BranchErrorCode;
  message?: string;
  /** Readable host name released by this deletion, if any. */
  releasedHost?: string | null;
  /** Code release the branch selected; it stays in storage (immutable, normal retention). */
  codeRelease?: CodeReleaseId;
}
