// A move of a site's storage as core answers it: `sites.moveStoragePlan`, `sites.moveStorage`,
// `sites.storageMove`, `sites.stopStorageMove` and `sites.resumeStorageMove`
// (src/core/sites/storage/move-schemas.ts, core-contract). A move view holds kinds, counts, times, states and
// fixed texts only; bucket, address and folder come only in the plan, which only the owner reads.
import type { CoreProblem, StorageKind, StorageTarget } from './storage-types';

/** One place of a plan: its kind, and its address for the owner. */
export interface MovePlace {
  kind: StorageKind;
  endpoint?: string;
  bucket?: string;
  /** Local disk: the folder on the server. */
  folder?: string;
}

/** A remark that does not stop the move (a Worker that may read the old bucket, billed read-back). */
export interface MoveWarning {
  code: string;
  message: string;
}

export interface MoveStoragePlan {
  site: string;
  /** The site id the owner types to confirm. */
  confirm: string;
  expect: { from: string };
  from: MovePlace;
  to: MovePlace;
  objects: number;
  bytes: number;
  /** The listing stopped at its limit: there are more. */
  truncated: boolean;
  includes: {
    live: boolean;
    preview: boolean;
    branchPreviews: number;
    media: number;
    codeReleases: number;
    releases: number;
  };
  largestObjectBytes: number;
  /** Operations of the site that are not finished: the switch waits for them. */
  unfinishedOperations: number;
  ontoPrevious: boolean;
  /** An unfinished move of this site (resume it instead). */
  resume: { move: string; copied: number; total: number; failedAt: string | null } | null;
  warnings: MoveWarning[];
  /** Why this move would be refused now; null: it would be accepted. */
  problem: CoreProblem | null;
}

/** Where a move goes: new storage, or back onto the site's kept old copy (Move back). */
export type MoveTarget = StorageTarget | { kind: 'previous' };

export interface MoveStorageInput {
  site: string;
  target: MoveTarget;
  confirm: string;
  expect: { from: string };
  /** Publishing, previews, rollbacks, code releases and branch previews wait for the whole move. */
  pausePublishing: boolean;
}

export type MoveState =
  'running' | 'stopping' | 'stopped' | 'failed' | 'finishing' | 'done' | 'cancelling' | 'cancelled';

export type MoveStep = 'copy' | 'verify' | 'switch' | 'caches';

export interface MoveError {
  step: string;
  code: string;
  message: string;
  at: string;
  attempts: number;
}

export interface MoveView {
  id: string;
  state: MoveState;
  step: MoveStep;
  from: { kind: StorageKind };
  to: { kind: StorageKind };
  objects: { total: number | null; copied: number; verified: number };
  bytes: { total: number | null; copied: number };
  /** Publishing waits for the whole move (the owner chose it); open again once it ends or stops. */
  pausePublishing: boolean;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  switchedAt?: string;
  operation: string | null;
  /** Its run is gone and nobody settled it yet: shown as failed; Resume settles it. */
  stalled: boolean;
  can: { stop: boolean; resume: boolean; cancel: boolean };
  /** Where live is served from: the old place until the switch. */
  serving: 'from' | 'to';
  error?: MoveError;
  warnings?: MoveWarning[];
}

export interface StorageMoveAnswer {
  site: string;
  move: MoveView | null;
}
