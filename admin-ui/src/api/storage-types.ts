// A site's storage as core answers it: `sites.storageSummary`, `sites.checkStorage` and
// `sites.checkStorageTarget` (src/core/sites/storage/schemas.ts, core-contract). Key variables are NAMES
// and set / missing, never values. Bucket, endpoint, region, account ID and folder come only to the
// installation's owner (`details: 'shown'`) and in the owner's target check.

export type StorageKind = 'local' | 'r2' | 's3' | 'other';

export type SetOrMissing = 'set' | 'missing';

export interface StorageUsage {
  objects: number;
  bytes: number;
  /** The count stopped at its limit: there are more. */
  truncated: boolean;
  countedAt: string;
}

export interface StorageLastCheck {
  at: string;
  read: boolean;
  write: boolean;
  by: 'manual' | 'move';
}

/** A refusal as core words it (code, category and a fixed message). */
export interface CoreProblem {
  code: string;
  category?: string;
  message: string;
}

export interface StorageSummary {
  site: string;
  kind: StorageKind;
  /** `hidden`: an organisation admin sees kind, usage and last check only. */
  details: 'shown' | 'hidden';
  endpoint?: string;
  bucket?: string;
  region?: string;
  accountId?: string;
  /** Local disk: the site's storage folder on the server. */
  folder?: string;
  keyIdEnv?: string;
  secretEnv?: string;
  /** Null for local disk (no keys), and when details are hidden. */
  keys: { keyId: SetOrMissing; secret: SetOrMissing } | null;
  /** Local disk: counted now. S3 kinds: the last count; null until one ran. */
  usage: StorageUsage | null;
  freeBytes?: number;
  lastCheck: StorageLastCheck | null;
  /** The old copy the site's last move kept (null: none); its bucket or folder only for the owner. */
  previous: PreviousCopy | null;
  canMove: boolean;
  /** Why the storage cannot be moved now, when `canMove` is false. */
  moveUnavailable?: CoreProblem;
}

/**
 * The old copy a move kept: the place it left, as it was at the switch (`objects` and `bytes` are what the
 * move copied from it). `removing`: its removal started and has not ended. `keys` null for local disk and
 * when details are hidden.
 */
export interface PreviousCopy {
  /** The move that left it: `sites.removePreviousStorage` names it as `previous`. */
  move: string;
  kind: StorageKind;
  state: 'kept' | 'removing';
  bucket?: string;
  folder?: string;
  objects: number;
  bytes: number;
  asOf: string;
  keys: { keyId: SetOrMissing; secret: SetOrMissing } | null;
}

/** Storage a site could move to: a kind and its fields; key variables by name. */
export type StorageTarget =
  | { kind: 'local' }
  | { kind: 'r2'; accountId: string; bucket: string; keyIdEnv: string; secretEnv: string }
  | { kind: 's3'; region: string; bucket: string; keyIdEnv: string; secretEnv: string }
  | { kind: 'other'; endpoint: string; region: string; bucket: string; keyIdEnv: string; secretEnv: string };

export type ProbeStepId = 'env' | 'reach' | 'list' | 'empty' | 'write' | 'read' | 'conditional' | 'delete' | 'space';

export type KeyField = 'keyIdEnv' | 'secretEnv';

export interface ProbeStep {
  id: ProbeStepId;
  /** null: not run (an earlier step stopped the check), or not needed yet. */
  ok: boolean | null;
  message?: string;
  /** What failed, as a stable code (for example STORAGE_TARGET_NOT_EMPTY). */
  code?: string;
  /** `env`: which variable is not set. */
  variable?: KeyField;
  /** The provider's answer: HTTP status and S3 error code only, never its text. */
  provider?: { status: number; code: string | null };
}

interface CheckFields {
  ok: boolean;
  kind: StorageKind;
  steps: ProbeStep[];
  /** Test keys (`_probe/…`) that could not be proven deleted. */
  leftover?: string[];
  checkedAt: string;
}

export interface CheckStorageTargetResult extends CheckFields {
  endpoint: string | null;
  region: string | null;
  /** The bucket is this site's own earlier copy: a move goes on from it. */
  ownCopy: boolean;
  free?: number;
  needed?: number;
  /** The NAME of the key-ID variable checked with (null for local disk). */
  checkedWith: string | null;
}

export interface CheckStorageResult extends CheckFields {
  usage: StorageUsage | null;
}
