// `branch delete`: retires the branch ref (CAS: same generation and selection
// plus `retired`), then releases its readable host name. Selections, code and
// media stay (immutable; normal retention). Idempotent: re-running after an
// unknown outcome finishes the deletion. Runs under the branch manager's
// state lock (index.ts wraps it).
//
// A deletion writes no intent. A caller that must be able to tell later what
// this deletion did (core's recovery) passes `begin`: it runs on the state
// database, in one transaction, after every check and before the first store
// write, with the deletion's evidence — the retirement operation id the ref
// will carry (as `retired.operation`, or in `sequence_log` when it only records
// a newer sequence on an already retired ref) and the ref it read. A throw
// there stops the deletion before it wrote anything. A later revival records in
// its intent's base which retirement it revived (`retired_by`) and the sequence
// log it replaced, so the evidence outlives a revival.
import type { DatabaseSync } from 'node:sqlite';

import type { OperationId } from '../publish/records.js';
import { rollBack } from '../shared/sqlite-transaction.js';
import { storeFailure } from '../publish/told-failure.js';
import { canonicalBytes } from '../shared/canonical.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { type BranchDeleteResult, type RemoveRequest, expectationProblem } from './requests.js';
import { type BranchHostRecord, type BranchLabel, type BranchRefRecord, type SequenceLogEntry, branchHostKey, branchLabel, branchNameProblem, branchRefKey, readBranchRef, readSelection, readableHostName } from '@foliwake/release-formats/branches';
import type { BranchErrorCode } from './index.js';

const JSON_TYPE = 'application/json';
/** Entries kept in a ref's sequence log. */
export const SEQUENCE_LOG_SIZE = 32;

/** What a deletion is about to do, recorded by `begin` before its first store write. */
export interface DeletionEvidence {
  branch: string;
  /** The operation id the retired ref (and a released host name) will carry. */
  retirement: OperationId;
  /** The deployment sequence of this request, or null. */
  sequence: number | null;
  /** The ref as read under the lock; the writes are conditional on its token. */
  before: { generation: number; selection: string; token: string; retired: boolean; sequence: number | null };
}

/**
 * A sequence log over its size loses its oldest entries, except those `kept` names (operations whose
 * recovery may still read them) and the newest one: their count bounds how far it can grow.
 */
export function trimLog(log: SequenceLogEntry[], kept: ReadonlySet<string>): SequenceLogEntry[] {
  let excess = log.length - SEQUENCE_LOG_SIZE;
  return log.filter((entry, index) => {
    if (excess <= 0 || index === log.length - 1 || kept.has(entry.operation)) return true;
    excess -= 1;
    return false;
  });
}

export function supersededMessage(branch: string, requested: number, stored: number): string {
  return `Branch ${branch} was already updated or deleted by a request with sequence ${stored}; this request (sequence ${requested}) is older and changed nothing.`;
}

export interface DeletionDeps {
  store: Store;
  db: DatabaseSync;
  defaultBranch: string;
  ts: () => string;
  newOperationId: () => OperationId;
  isDeploySequence: (value: unknown) => value is number;
  readHostRecord: (name: string) => Promise<{ record: BranchHostRecord; token: string } | null>;
}

/** Runs `begin` in one immediate transaction on the state database. */
function recordBegin(db: DatabaseSync, begin: NonNullable<RemoveRequest['begin']>, evidence: DeletionEvidence): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    begin(db, evidence);
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

export function createRemove({ store, db, defaultBranch, ts, newOperationId, isDeploySequence, readHostRecord }: DeletionDeps) {
  return async function remove({ branch, sequence, expectSelection, begin, retain }: RemoveRequest = {}): Promise<BranchDeleteResult> {
    const problem = branchNameProblem(branch);
    const failed = (code: BranchErrorCode, message: string, label: BranchLabel | null = null): BranchDeleteResult => ({ operationId: null, branch, label, state: 'failed', code, message });
    if (problem !== null || typeof branch !== 'string') return failed('BRANCH_NAME_INVALID', `Invalid branch name ${JSON.stringify(branch)}: ${problem}.`);
    if (sequence !== undefined && sequence !== null && !isDeploySequence(sequence)) return failed('BRANCH_REQUEST_INVALID', `Invalid sequence ${JSON.stringify(sequence)}; expected a positive integer.`);
    const ordered = isDeploySequence(sequence) ? sequence : undefined;
    const label = branchLabel(branch);
    if (branch === defaultBranch) return failed('BRANCH_DEFAULT_PROTECTED', `${branch} is the default branch; it cannot be deleted.`, label);
    const operation = newOperationId();
    try {
      const found = await readBranchRef(store, label);
      if (!found) return failed('BRANCH_NOT_FOUND', `Branch ${branch} has no preview.`, label);
      if (found.ref.branch !== branch) return failed('BRANCH_LABEL_COLLISION', `Label ${label} already belongs to branch ${JSON.stringify(found.ref.branch)}.`, label);
      const unexpected = expectationProblem(branch, found.ref, expectSelection);
      if (unexpected) return failed('BRANCH_CONFLICT', unexpected, label);
      const head = await readSelection(store, label, found.ref.selection);
      // Deployment ordering: a delete older than the last ordered update or
      // delete (e.g. a delayed run after the branch was pushed again) never
      // retires the newer revival. Equal sequence on a retired ref: a re-run.
      const stored = typeof found.ref.sequence === 'number' ? found.ref.sequence : undefined;
      if (ordered !== undefined && stored !== undefined && (ordered < stored || (ordered === stored && !found.ref.retired))) {
        return failed('BRANCH_SUPERSEDED', supersededMessage(branch, ordered, stored), label);
      }
      if (begin) {
        recordBegin(db, begin, {
          branch,
          retirement: operation,
          sequence: ordered ?? null,
          before: { generation: found.ref.generation, selection: found.ref.selection, token: found.token, retired: Boolean(found.ref.retired), sequence: stored ?? null },
        });
      }
      let state: 'done' | 'noop' = 'noop';
      if (found.ref.retired && ordered !== undefined && (stored === undefined || ordered > stored)) {
        // Already deleted: record the newer sequence (same body otherwise), so
        // an update older than this delete cannot revive the branch; the log
        // says this request wrote it (recovery reads it, also after later writes).
        const log = trimLog([...(found.ref.sequence_log ?? []), { sequence: ordered, operation }], retain ? retain(db) : new Set());
        const bumped: BranchRefRecord = { ...found.ref, sequence: ordered, sequence_log: log };
        let applied = false;
        try {
          applied = (await store.putIfMatch(branchRefKey(label), canonicalBytes(bumped), found.token, JSON_TYPE)).status === 'ok';
        } catch (error) {
          if (!(error instanceof StoreError)) throw error;
        }
        if (!applied) {
          const now = await readBranchRef(store, label);
          if (!now?.ref.retired || !now.ref.sequence_log?.some((entry) => entry.operation === operation)) return failed('BRANCH_CONFLICT', `Branch ${branch} changed while it was being deleted (or the store did not confirm); nothing was deleted. Re-run the delete.`, label);
        }
      }
      if (!found.ref.retired) {
        const retired: BranchRefRecord = { ...found.ref, ...(ordered !== undefined ? { sequence: ordered } : {}), retired: { operation, at: ts() } };
        let applied = false;
        try {
          applied = (await store.putIfMatch(branchRefKey(label), canonicalBytes(retired), found.token, JSON_TYPE)).status === 'ok';
        } catch (error) {
          if (!(error instanceof StoreError)) throw error;
        }
        if (!applied) {
          const now = await readBranchRef(store, label);
          if (now?.ref.retired?.operation !== operation) {
            return failed('BRANCH_CONFLICT', now?.ref.retired
              ? `Branch ${branch} was deleted concurrently.`
              : `Branch ${branch} changed while it was being deleted (or the store did not confirm); nothing was deleted. Re-run the delete.`, label);
          }
        }
        state = 'done';
      }
      // Release the readable host name, if the incarnation retired here owns
      // it: a record renewed for a newer generation belongs to a revival that
      // raced this deletion and is left alone (its CAS token changed too, so a
      // stale release cannot land).
      let releasedHost: string | null = null;
      const name = readableHostName(branch);
      const retiredGeneration = found.ref.generation;
      for (let attempt = 0; name && attempt < 3; attempt++) {
        const host = await readHostRecord(name);
        const owned = host !== null && host.record.state === 'active' && host.record.branch === branch &&
          host.record.generation <= retiredGeneration;
        if (!owned) break;
        const released: BranchHostRecord = { ...host.record, state: 'released', operation, at: ts() };
        if ((await store.putIfMatch(branchHostKey(name), canonicalBytes(released), host.token, JSON_TYPE)).status === 'ok') {
          releasedHost = name;
          state = 'done';
          break;
        }
        if (attempt === 2) return failed('BRANCH_CONFLICT', `The readable host name ${name} changed while ${branch} was being deleted; re-run the delete.`, label);
      }
      return {
        operationId: state === 'done' ? operation : null,
        branch,
        label,
        state,
        releasedHost,
        codeRelease: head.code_release,
        ...(state === 'noop' ? { message: `Branch ${branch} is already deleted.` } : {}),
      };
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      return failed('BRANCH_STORE_FAILED', `${storeFailure(error)} Re-run the delete.`, label);
    }
  };
}
