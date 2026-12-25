// The binding records of a site (binding.ts): site.json in the bucket and site-binding.json in the
// state directory, their types and builders, and how they are read.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { optionalPropertyOf, propertyOf } from '../publish/records.js';
import type { Store } from '../store/types.js';
import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';
import type { CredentialedSite } from './config.js';

export const SITE_BINDING_KEY = 'site.json';
export const STATE_BINDING_FILE = 'site-binding.json';
export const SITE_BINDING_SCHEMA = 'site-binding/1';
export const STATE_BINDING_SCHEMA = 'site-state-binding/1';
const LIVE_KEY = 'refs/live.json';

/** site.json in a site's bucket. */
export interface StoreBindingRecord {
  schema: typeof SITE_BINDING_SCHEMA;
  site: string;
  storage_target: string;
  created_at: string;
  adopted: boolean;
}

/** <stateDir>/site-binding.json. */
export interface StateBindingRecord {
  schema: typeof STATE_BINDING_SCHEMA;
  site: string;
  storage_target: string;
  created_at: string;
  adopted: boolean;
}

/** What checkBinding() is asked to allow. */
export type BindingIntent = 'init' | 'use' | 'adopt';

/** The parts of a resolved Site the binding checks read. */
export type BindingSite = Pick<CredentialedSite, 'id' | 'storageTarget' | 'stateDir' | 'dbPath' | 'store'>;

//   SITE_BINDING_CONFLICT  the bucket is bound to another site or storage target (or site.json is unreadable)
//   SITE_NOT_ADOPTED       the bucket or state is not bound to this site yet (init or `site adopt` first)
//   SITE_STATE_CONFLICT    the state directory belongs to another site/target or holds history
//                          that does not match this bucket
//   SITE_RESET_UNFINISHED  a storage reset stopped halfway: only the reset, run again, binds the site
export type SiteBindingErrorCode =
  'SITE_BINDING_CONFLICT' | 'SITE_NOT_ADOPTED' | 'SITE_STATE_CONFLICT' | 'SITE_RESET_UNFINISHED';

export class SiteBindingError extends Error {
  declare readonly code: SiteBindingErrorCode;
  declare readonly details: Record<string, unknown>;

  constructor(code: SiteBindingErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SiteBindingError';
    this.code = code;
    this.details = details;
  }
}

export const stateBindingPath = (stateDir: string): string => path.join(stateDir, STATE_BINDING_FILE);

interface BindingFields {
  site: string;
  storageTarget: string;
  createdAt: string;
  adopted?: boolean;
}

export function storeBindingRecord({
  site,
  storageTarget,
  createdAt,
  adopted = false,
}: BindingFields): StoreBindingRecord {
  return { schema: SITE_BINDING_SCHEMA, site, storage_target: storageTarget, created_at: createdAt, adopted };
}

export function stateBindingRecord({
  site,
  storageTarget,
  createdAt,
  adopted = false,
}: BindingFields): StateBindingRecord {
  return { schema: STATE_BINDING_SCHEMA, site, storage_target: storageTarget, created_at: createdAt, adopted };
}

// JSON of a body, file or SQLite text; undefined when it is not JSON. Other
// values make Buffer.from() throw, which also gives undefined.
export function parse(bytes: unknown): unknown {
  try {
    if (typeof bytes === 'string') return JSON.parse(Buffer.from(bytes).toString('utf8'));
    if (bytes instanceof Uint8Array) return JSON.parse(Buffer.from(bytes).toString('utf8'));
    return undefined;
  } catch {
    return undefined;
  }
}

// schema, site and storage_target of a parsed binding record are as expected.
function isBindingRecord(record: unknown, schema: string): boolean {
  return (
    optionalPropertyOf(record, 'schema') === schema &&
    typeof propertyOf(record, 'site') === 'string' &&
    typeof propertyOf(record, 'storage_target') === 'string'
  );
}

// The bucket's binding record, or null when the bucket has none. Used by the
// origin at start-up to refuse serving a bucket bound to a different site.
export async function readSiteBinding(store: Pick<Store, 'get'>): Promise<StoreBindingRecord | null> {
  const result = await store.get(SITE_BINDING_KEY);
  if (result.status !== 'ok') return null;
  const record = parse(result.body);
  if (!isBindingRecord(record, SITE_BINDING_SCHEMA)) {
    throw new SiteBindingError(
      'SITE_BINDING_CONFLICT',
      `${SITE_BINDING_KEY} in this bucket is not a ${SITE_BINDING_SCHEMA} record. Inspect the bucket; nothing was changed.`,
    );
  }
  // schema, site and storage_target checked above; the other fields are
  // written with them by writeStoreBinding() and trusted, as before.
  return record as StoreBindingRecord;
}

export async function readStateBinding(stateDir: string): Promise<StateBindingRecord | null> {
  let text: Buffer;
  try {
    text = await readFile(stateBindingPath(stateDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; // fs/promises rejects with a system error
    throw error;
  }
  return stateBindingOf(text, stateDir);
}

/** The state binding record in `text`, the bytes of `<stateDir>/site-binding.json`; SITE_STATE_CONFLICT if not one. */
export function stateBindingOf(text: Uint8Array, stateDir: string): StateBindingRecord {
  const record = parse(text);
  if (!isBindingRecord(record, STATE_BINDING_SCHEMA)) {
    throw new SiteBindingError(
      'SITE_STATE_CONFLICT',
      `${stateBindingPath(stateDir)} is not a ${STATE_BINDING_SCHEMA} record. ` +
        'Inspect or move the state directory; nothing was changed.',
    );
  }
  // schema, site and storage_target checked above; the rest is trusted, as before.
  return record as StateBindingRecord;
}

// Status only: the body is never parsed (an unreadable ref still counts as present).
export async function bucketHasLive(store: Pick<Store, 'get'>): Promise<boolean> {
  return (await createRawReader(store).readObjectRaw(LIVE_KEY)).status === 'ok';
}
