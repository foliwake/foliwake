// The cancel of a storage move and the removal of the site's kept old copy as core answers them:
// `sites.cancelStorageMove`, `sites.removePreviousStoragePlan`, `sites.removePreviousStorage`, and the results
// of their operations, `site.cancel-storage-move` and `site.remove-old-storage`
// (src/core/sites/storage/side-schemas.ts, core-contract). Results hold kinds and counts only; the bucket or
// folder of the old copy comes only in the removal plan, which only the owner reads.
import type { CoreOperation } from './core';
import type { CoreProblem, SetOrMissing, StorageKind } from './storage-types';

/** An operation of core with its kind's own result. */
export type OperationWith<R> = Omit<CoreOperation, 'result'> & { result?: R };

export interface CancelStorageMoveResult {
  site: string;
  move: string;
  /** Files the move had added to the storage it was moving to, deleted. */
  deleted: number;
  /** The move had switched the site's state over; it points at the site's storage again. */
  bindingRestored: boolean;
  /** Refs of the kept old copy a move back had changed, put back as they were. */
  refsRestored: number;
  /** Refs of the kept old copy changed since by someone else than the move: left as they are. */
  refsLeftChanged: number;
}

export interface RemovePreviousStoragePlan {
  site: string;
  /** The site id the owner types to confirm. */
  confirm: string;
  /** The old copy: the move that left it (sent back as `previous`), its kind and where it is. */
  previous: { move: string; kind: StorageKind; endpoint?: string; bucket?: string; folder?: string };
  /** What the move copied from it, at its switch. */
  objects: number;
  bytes: number;
  asOf: string;
  /** Whether its key variables are set (null for local disk). */
  keys: { keyId: SetOrMissing; secret: SetOrMissing } | null;
  /** Why the removal would be refused now; null: it would be accepted. */
  problem: CoreProblem | null;
}

export interface RemovePreviousStorageInput {
  site: string;
  /** The site id, typed by the owner. */
  confirm: string;
  /** The old copy the plan showed (`plan.previous.move`): another one is never removed in its place. */
  previous: string;
}

export interface RemovePreviousStorageResult {
  site: string;
  move: string;
  kind: StorageKind;
  /** Files deleted (a folder on this server's disk: the files it held). */
  deleted: number;
}
