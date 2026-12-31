import { setImmediate } from 'node:timers/promises';
import {
  INLINE_LIMITS,
  PART_LIMITS,
  parseRedirectObject,
  type RedirectPart,
  RedirectTable,
  redirectSlot,
  terminal,
  redirectKey,
  REDIRECT_LIMITS,
  REDIRECT_SCHEMA,
  PREFIX_SCHEMA,
  redirectVersion,
  type StoredRule,
  validRedirectManifest,
  validateRedirectObject,
} from '@foliwake/release-formats/redirect-object';
import { isPattern, matchingRule } from '@foliwake/release-formats/redirects';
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
import { mapBounded, forEachBounded } from '../shared/bounded.js';
import { PublishError } from '../publish/errors.js';
import type { RedirectReview } from './compile.js';

interface Part {
  ref: RedirectPart;
  bytes: Buffer;
}

export interface RedirectBuild {
  parts: Part[];
  bytes: Buffer;
  manifest: RedirectManifest;
}

type Release = Pick<SiteReleaseRecord, 'redirects'>;

function tuples(rules: StoredRule[]) {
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
  return { rows, tables };
}

function group() {
  return { rules: [] as StoredRule[], suppressed: [] as string[] };
}

function split(review: RedirectReview) {
  const root = group();
  const slots = Array.from({ length: PART_LIMITS.count }, group);
  const bucket = (source: string) => (isPattern(source) ? root : slots[redirectSlot(source)]!);
  for (const rule of review.rules) bucket(rule.source).rules.push(rule);
  for (const source of [...review.suppressed].sort()) bucket(source).suppressed.push(source);
  return { root, slots };
}

function finish(review: RedirectReview, format: RedirectManifest['format'], bytes: Buffer, parts: Part[]) {
  const manifest = { format, digest: digestBytes(bytes), rows: review.rules.length, bytes: bytes.length };
  const invalid = () => refuse(review, 'Check the final paths and table locations.');
  const root = parseRedirectObject(bytes, manifest);
  if (!root) return invalid();
  for (const part of parts) {
    if (!parseRedirectObject(part.bytes, part.ref)) return invalid();
  }
  if (parts.length && !terminal(new RedirectTable(review.rules.map((row) => [row.source, row])))) return invalid();
  return { bytes, manifest, parts };
}

function partitioned(review: RedirectReview) {
  const { root, slots } = split(review);
  const schema = PREFIX_SCHEMA;
  const parts: Part[] = [];
  let total = 0;
  for (const [slot, { rules, suppressed }] of slots.entries()) {
    const rows = rules.length;
    const omitted = suppressed.length;
    if (!rows && !omitted) continue;
    const bytes = canonicalBytes({ schema, ...tuples(rules), suppressed });
    total += bytes.length;
    if (total > REDIRECT_LIMITS.bytes) return refuse(review, 'Reduce the compiled redirects to 24 MiB per site.');
    if (bytes.length > PART_LIMITS.bytes || rows + omitted > PART_LIMITS.rows) {
      return refuse(review, 'Shorten or consolidate redirects. One address group exceeds 2 MiB or 8,192 rows.');
    }
    const ref = { slot, digest: digestBytes(bytes), bytes: bytes.length, rows, omitted };
    parts.push({ ref, bytes });
  }
  const directory = parts.map(({ ref }) => ref);
  const bytes = canonicalBytes({ schema, ...tuples(root.rules), suppressed: root.suppressed, parts: directory });
  if (bytes.length + total > REDIRECT_LIMITS.bytes) {
    return refuse(review, 'Reduce the compiled redirects to 24 MiB per site.');
  }
  return finish(review, schema, bytes, parts);
}

/** A refused build has no bytes. In particular it must never be published as removal of the previous table. */
export function buildRedirectObject(review: RedirectReview): RedirectBuild | null {
  if (!review.accepted) return null;
  const rules = review.rules;
  if (rules.length + review.suppressed.size > REDIRECT_LIMITS.rows) {
    return refuse(review, 'Reduce the table to 100,000 rules across all languages.');
  }
  if (rules.length <= INLINE_LIMITS.rows && !rules.some((rule) => isPattern(rule.source))) {
    const bytes = canonicalBytes({ schema: REDIRECT_SCHEMA, ...tuples(rules) });
    if (bytes.length <= INLINE_LIMITS.bytes) return finish(review, REDIRECT_SCHEMA, bytes, []);
  }
  return partitioned(review);
}

function refuse(review: RedirectReview, fix: string): null {
  const at = review.rules[0]?.at ?? review.omitted[0]!.at;
  review.errors.push({ code: 'REDIRECT_OBJECT_INVALID', at, column: null, fix });
  review.accepted = false;
  review.rules = [];
  return null;
}

/** Both channels use create-only objects. A header-only table has a digest of its own for review. */
export async function storeRedirects(store: Store, prefix: KeyPrefix, build: RedirectBuild): Promise<Release> {
  const { manifest, bytes } = build;
  await forEachBounded(build.parts, 8, async ({ bytes, ref }) => {
    const key = redirectKey(ref.digest, prefix);
    const old = await readBounded(store, key, ref.bytes);
    if (old.status === 'missing') await putEntryObject(store, key, bytes, JSON_TYPE);
    else if (old.status !== 'ok' || digestBytes(old.body) !== ref.digest) throw invalid();
  });
  await putEntryObject(store, redirectKey(manifest.digest, prefix), bytes, JSON_TYPE);
  return { redirects: manifest };
}

export const REDIRECT_REPAIR = 'Sync the sources and preview redirects again.';

function invalid() {
  return new PublishError('PUBLISH_REDIRECTS_INVALID', 'The redirect table is missing or damaged. ' + REDIRECT_REPAIR);
}

async function read(store: Store, prefix: KeyPrefix, ref: RedirectManifest | RedirectPart) {
  const object = await readBounded(store, redirectKey(ref.digest, prefix), ref.bytes);
  if (object.status !== 'ok') throw invalid();
  const validation = validateRedirectObject(object.body, ref);
  let step = validation.next();
  while (!step.done) {
    await setImmediate();
    step = validation.next();
  }
  if (!step.value) throw invalid();
  return { bytes: object.body, rules: step.value };
}

export async function readRedirectRoot(store: Store, prefix: KeyPrefix, release: Release) {
  const manifest = release.redirects;
  if (manifest === undefined) return null;
  if (redirectVersion(manifest?.format) > redirectVersion(PREFIX_SCHEMA)) {
    throw new PublishError('PUBLISH_REDIRECTS_UNSUPPORTED', 'Update the server to read this redirect format.');
  }
  if (!validRedirectManifest(manifest)) throw invalid();
  return { manifest, ...(await read(store, prefix, manifest)) };
}

export async function readReleaseRedirects(store: Store, prefix: KeyPrefix, release: Release) {
  const root = await readRedirectRoot(store, prefix, release);
  if (!root) return null;
  if (!root.rules.parts.size) return { ...root, parts: [] };
  const rows = [...root.rules.values()];
  const suppressed = [...root.rules.suppressed];
  const parts = await mapBounded([...root.rules.parts.values()], 8, async (ref) => {
    const { bytes, rules } = await read(store, prefix, ref);
    for (const rule of rules.values()) rows.push(rule);
    for (const source of rules.suppressed) suppressed.push(source);
    return { bytes, ref };
  });
  rows.sort((a, b) => (a.source < b.source ? -1 : 1));
  const rules = new RedirectTable();
  for (const rule of rows) rules.set(rule.source, rule);
  for (const source of suppressed.sort()) rules.suppressed.add(source);
  if (!terminal(rules)) throw invalid();
  return { ...root, parts, rules };
}

export function redirectIndex(store: Store, prefix: KeyPrefix, release: Release) {
  let loaded: ReturnType<typeof readRedirectRoot> | undefined;
  const pending = new Map<number, ReturnType<typeof read>>();
  const load = () => (loaded ??= readRedirectRoot(store, prefix, release));
  async function exact(path: string) {
    const root = await load();
    if (!root) return;
    const part = root.rules.parts.get(redirectSlot(path));
    if (!part) return root.rules;
    const result = pending.get(part.slot) ?? read(store, prefix, part);
    pending.set(part.slot, result);
    return (await result).rules;
  }
  async function find(path: string) {
    const root = await load();
    if (root) return matchingRule((await exact(path))!, path, root.rules);
  }
  return { load, exact, find };
}
