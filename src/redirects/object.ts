import { setImmediate } from 'node:timers/promises';
import {
  parseRedirectObject,
  redirectKey,
  REDIRECT_LIMITS,
  REDIRECT_SCHEMA,
  PREFIX_SCHEMA,
  redirectVersion,
  type StoredRule,
  validRedirectManifest,
  validateRedirectObject,
} from '@foliwake/release-formats/redirect-object';
import { isPattern } from '@foliwake/release-formats/redirects';
import type { RedirectSource } from '@foliwake/release-formats/site-config';
import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';
import {
  JSON_TYPE,
  type KeyPrefix,
  putEntryObject,
  type RedirectManifest,
  type SiteReleaseRecord,
} from '@foliwake/versioned-repository/foliwake-records';
import { readBounded, type Store } from '@foliwake/versioned-repository/store';
import { PublishError } from '../publish/errors.js';
import type { RedirectReview } from './compile.js';

export interface RedirectBuild {
  bytes: Buffer;
  manifest: RedirectManifest;
}

type Release = Pick<SiteReleaseRecord, 'redirects'>;

function packed(rules: StoredRule[], schema: RedirectManifest['format'], suppressed: Set<string>) {
  // The table dictionary is private. It preserves row locations for rechecking after page changes.
  const tables: RedirectSource[] = [];
  const indexes = new Map<string, number>();
  const rows = rules.map(({ source, destination, status, exactOnly, at }) => {
    const from = { source: at.source, path: at.path, tab: at.tab };
    const key = JSON.stringify(from);
    if (!indexes.has(key)) {
      indexes.set(key, tables.length);
      tables.push(from);
    }
    return [source, destination, status, !!exactOnly, indexes.get(key), at.row];
  });
  const extra = schema === PREFIX_SCHEMA ? { suppressed: [...suppressed].sort() } : {};
  return canonicalBytes({ schema, rows, tables, ...extra });
}

/** A refused build has no bytes. In particular it must never be published as removal of the previous table. */
export function buildRedirectObject(review: RedirectReview): RedirectBuild | null {
  if (!review.accepted) return null;
  const rules = review.rules;
  if (rules.length > REDIRECT_LIMITS.rows) return refuse(review, 'Reduce the table to 20,000 rules.');
  const format = rules.some((rule) => isPattern(rule.source)) ? PREFIX_SCHEMA : REDIRECT_SCHEMA;
  const bytes = packed(rules, format, review.suppressed);
  if (bytes.length > REDIRECT_LIMITS.bytes) return refuse(review, 'Reduce the redirect object to 4 MiB.');
  const manifest: RedirectManifest = {
    format,
    digest: digestBytes(bytes),
    rows: rules.length,
    bytes: bytes.length,
  };
  if (!parseRedirectObject(bytes, manifest)) return refuse(review, 'Check the final paths and table locations.');
  return { bytes, manifest };
}

function refuse(review: RedirectReview, fix: string): null {
  const at = review.rules[0]!.at;
  review.errors.push({ code: 'REDIRECT_OBJECT_INVALID', at, column: null, fix });
  review.accepted = false;
  review.rules = [];
  return null;
}

/** Both channels use create-only objects. A header-only table has a digest of its own for review. */
export async function storeRedirects(store: Store, prefix: KeyPrefix, build: RedirectBuild): Promise<Release> {
  const { manifest, bytes } = build;
  await putEntryObject(store, redirectKey(manifest.digest, prefix), bytes, JSON_TYPE);
  return { redirects: manifest };
}

function invalid() {
  return new PublishError('PUBLISH_REDIRECTS_INVALID', 'The release has a missing or damaged redirect table.');
}

export async function readReleaseRedirects(store: Store, prefix: KeyPrefix, release: Release) {
  const manifest = release.redirects;
  if (manifest === undefined) return null;
  if (redirectVersion(manifest?.format) > redirectVersion(PREFIX_SCHEMA)) {
    throw new PublishError('PUBLISH_REDIRECTS_UNSUPPORTED', 'Update the server to read this redirect format.');
  }
  if (!validRedirectManifest(manifest)) throw invalid();
  const object = await readBounded(store, redirectKey(manifest.digest, prefix), manifest.bytes);
  if (object.status !== 'ok') throw invalid();
  const validation = validateRedirectObject(object.body, manifest);
  let step = validation.next();
  while (!step.done) {
    await setImmediate();
    step = validation.next();
  }
  const rules = step.value;
  if (!rules) throw invalid();
  return { manifest, bytes: object.body, rules };
}
