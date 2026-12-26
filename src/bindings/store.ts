// The private objects of bindings in a site's store (structured-content.md §6.2, §6.5), served by no route:
//
//   bindings/v1/<domain>/uses/<sha256 hex>.json   a uses record, its exact bytes, named by their digest
//   bindings/v1/evidence/<site release>.json      the preview evidence of one preview site release
//   bindings/v1/<domain>/usage/<site release>.json the usage index of one site release (usage-cache.ts), a cache
//
// Uses records are uploaded with the page that names them (create-only, content-addressed). Evidence is written once
// per preview site release, before that release's record. Both are written by the publisher, under its state lock.
import { putRecordAt } from '@foliwake/versioned-repository/foliwake-records';

import { type Digest, digestBytes } from '../shared/canonical.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import type { BindingDomain } from './records.js';

export const BINDINGS_PREFIX = 'bindings/v1/';

const JSON_TYPE = 'application/json';
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SITE_RELEASE = /^sr_[0-9a-f]{32}$/;

/** The key of a domain's uses record. */
export function usesKey(domain: BindingDomain, digest: Digest): string {
  if (!DIGEST.test(digest)) throw new Error(`uses record: "${digest}" is not sha256:<64 hex>`);
  return `${BINDINGS_PREFIX}${domain}/uses/${digest.slice('sha256:'.length)}.json`;
}

/** The key of the evidence of a preview site release. */
export function evidenceKey(siteRelease: string): string {
  if (!SITE_RELEASE.test(siteRelease)) throw new Error(`evidence: "${siteRelease}" is not a site release ID`);
  return `${BINDINGS_PREFIX}evidence/${siteRelease}.json`;
}

/** The create-only upload of a uses record, prepared with the page that names it. */
export function usesUpload(domain: BindingDomain, record: Uint8Array) {
  return { key: usesKey(domain, digestBytes(record)), bytes: Buffer.from(record), contentType: JSON_TYPE };
}

/** Thrown when a stored binding object does not hold what its name says. */
export class BindingStoreIntegrity extends StoreError {
  constructor(message: string) {
    super('integrity', message);
  }
}

/** The bytes of a uses record, or null when the store has none; bytes of another digest are an integrity failure. */
export async function readUses(store: Pick<Store, 'get'>, domain: BindingDomain, digest: Digest) {
  const object = await store.get(usesKey(domain, digest));
  if (object.status !== 'ok') return null;
  if (digestBytes(object.body) !== digest)
    throw new BindingStoreIntegrity(`${usesKey(domain, digest)} holds other bytes`);
  return new Uint8Array(object.body);
}

/** A stored JSON object, or null when the store has none. */
export async function readJsonObject(store: Pick<Store, 'get'>, key: string): Promise<unknown> {
  const object = await store.get(key);
  return object.status === 'ok' ? (JSON.parse(object.body.toString('utf8')) as unknown) : null;
}

/** Writes a JSON record create-only at its key (canonical bytes). */
export async function putBindingRecord(store: Store, key: string, record: unknown): Promise<void> {
  await putRecordAt(store, key, record);
}
