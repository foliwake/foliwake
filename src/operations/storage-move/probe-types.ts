// The shapes of a storage check (./target-check.ts): its steps, what it is given and what it answers.
import type { StorageKind } from '../../shared/storage-kind.js';
import type { StoreBindingRecord } from '../../sites/binding-records.js';
import type { S3StoreOptions } from '../../store/s3.js';
import type { CatalogPlace } from '../../catalog/journal/presence.js';

export const PROBE_STEPS = [
  'env',
  'reach',
  'list',
  'empty',
  'write',
  'read',
  'conditional',
  'delete',
  'space',
] as const;
export type ProbeStepId = (typeof PROBE_STEPS)[number];
export type KeyVariable = 'keyIdEnv' | 'secretEnv';

export interface ProbeStep {
  id: ProbeStepId;
  /** null: not run (an earlier step stopped the check), or not needed yet. */
  ok: boolean | null;
  message?: string;
  /** What failed, as a stable code (`empty`: STORAGE_TARGET_NOT_EMPTY or STORAGE_TARGET_FOREIGN). */
  code?: string;
  variable?: KeyVariable;
  provider?: { status: number; code: string | null };
}

export interface ProbeSubject {
  siteId: string;
  kind: StorageKind;
  /** The store settings as the loader resolved them; key values may be null when a variable is not set. */
  store: Omit<S3StoreOptions, 'accessKeyId' | 'secretAccessKey'> & {
    accessKeyId: string | null;
    secretAccessKey: string | null;
  };
  /** `<normalized endpoint>/<bucket>`: what this site's `site.json` names in its own copy. */
  storageTarget: string;
  /** The key variables that are named and not set. */
  missing: readonly KeyVariable[];
}

export interface ProbeOptions {
  /** `target`: storage to move to (also: empty, and space on local disk). `current`: the site's own storage. */
  mode: 'target' | 'current';
  /** Bytes the site holds now (the free-space step); null when not known. */
  neededBytes?: number | null;
  /**
   * Whether a move of this site onto this target is recorded, so a bucket holding this site's own copy may
   * be gone on from. Absent (no move records yet): such a bucket is refused as not empty.
   */
  ownCopyRecorded?: (binding: StoreBindingRecord) => Promise<boolean>;
  /**
   * Whether a storage that holds nothing but keys of a media catalog may take the one of this site. Absent: such a
   * bucket is refused as not empty.
   */
  catalogLeftover?: (storage: CatalogPlace) => Promise<boolean>;
}

export interface ProbeReport {
  ok: boolean;
  steps: ProbeStep[];
  /** The bucket is this site's own earlier copy (its `site.json` names this site and this target). */
  own: boolean;
  /** Test files that could not be proven deleted (`_probe/…` keys only). */
  leftover: string[];
  free?: number;
  needed?: number;
  /** Fixed diagnostic lines (step, kind, status, known code) for the server's log; never key values. */
  detail: string[];
}
