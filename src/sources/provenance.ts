// Release provenance: which state database
// and which identity state produced a release. Written by the publisher for
// every release it is about to make current — publish, preview, code
// promotion, rollback, init and every rebase go through its single commit
// loop, and recovery only resends a CAS whose record was written before it —
// as an immutable, create-only object, before the ref CAS:
//
//   <prefix>provenance/<site_release>.json   (prefix `preview/` for preview)
//   { schema: "release-provenance/1", site, channel, site_release, generation,
//     site_release_digest, content_release, content_release_digest,
//     db_instance, ledger_seq, pages: { <page_id>: { source, native_id } | null } }
//
// The digests bind the record to the exact bytes of the site-release and
// content-release objects. A per-channel format-transition marker
// (<prefix>provenance/transition.json, also kept in the database) states the
// first generation that has records: a release at or after it without a
// valid record is an error, never "an old release". Sites whose database
// never initialized identity state (the single-folder layout) write
// nothing, so their buckets stay byte-identical.
//
// Scope: protection against inconsistent state and accidental changes
// (another or an older state database, a hand-edited manifest), not against
// an attacker with full storage access. No plugin code is imported here.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { canonicalBytes, digestBytes, digestRecord, hexOf } from '../shared/canonical.js';
import { count } from '../observability/timings.js';

/** The content-addressed ID of a content-release object (as src/publish/records.ts computes it). */
export const contentReleaseIdOf = (record: unknown): string => `cr_${hexOf(digestRecord(record))}`;
import type { Store } from '../store/types.js';

export const PROVENANCE_SCHEMA = 'release-provenance/1';
export const TRANSITION_SCHEMA = 'provenance-transition/1';

export type Channel = 'live' | 'preview';

export interface ProvenanceRecord {
  schema: typeof PROVENANCE_SCHEMA;
  site: string;
  channel: Channel;
  site_release: string;
  generation: number;
  site_release_digest: string;
  content_release: string;
  content_release_digest: string;
  db_instance: string;
  ledger_seq: number;
  pages: Record<string, { source: string; native_id: string } | null>;
}

export interface TransitionMarker {
  schema: typeof TRANSITION_SCHEMA;
  site: string;
  channel: Channel;
  from_generation: number;
  db_instance: string;
}

const prefixOf = (channel: Channel): string => (channel === 'preview' ? 'preview/' : '');
export const provenanceKey = (channel: Channel, siteRelease: string): string => `${prefixOf(channel)}provenance/${siteRelease}.json`;
export const transitionKey = (channel: Channel): string => `${prefixOf(channel)}provenance/transition.json`;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown): number | null => (typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null);
const hasTable = (db: DatabaseSync, name: string): boolean => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

function meta(db: DatabaseSync, site: string, key: string): string | null {
  if (!hasTable(db, 'source_meta')) return null;
  const row: unknown = db.prepare('SELECT value FROM source_meta WHERE site = ? AND key = ?').get(site, key);
  return isRecord(row) && typeof row.value === 'string' ? row.value : null;
}

function setMeta(db: DatabaseSync, site: string, key: string, value: string): void {
  db.prepare('INSERT INTO source_meta (site, key, value) VALUES (?, ?, ?) ON CONFLICT(site, key) DO UPDATE SET value = excluded.value').run(site, key, value);
}

/** Creates the database's identity (a random instance ID and the ledger sequence) when missing. Call with the identity tables in place. */
export function ensureDbInstance(db: DatabaseSync, site: string): { instance: string; seq: number } {
  let instance = meta(db, site, 'db_instance');
  if (instance === null) {
    instance = randomUUID();
    setMeta(db, site, 'db_instance', instance);
  }
  const seq = Number(meta(db, site, 'ledger_seq') ?? '0');
  if (meta(db, site, 'ledger_seq') === null) setMeta(db, site, 'ledger_seq', '0');
  return { instance, seq };
}

/** Increments the ledger sequence (inside the transaction that commits bindings or acceptances). */
export function bumpLedgerSeq(db: DatabaseSync, site: string): number {
  const next = Number(meta(db, site, 'ledger_seq') ?? '0') + 1;
  setMeta(db, site, 'ledger_seq', String(next));
  return next;
}

/** The database's provenance identity, or null when identity state was never initialized here (the single-folder layout). */
export function provenanceIdentity(db: DatabaseSync, site: string): { instance: string; seq: number; transitions: Record<Channel, number | null> } | null {
  const instance = meta(db, site, 'db_instance');
  if (instance === null) return null;
  const transition = (channel: Channel): number | null => {
    const value = meta(db, site, `provenance_from_${channel}`);
    return value === null ? null : Number(value);
  };
  return { instance, seq: Number(meta(db, site, 'ledger_seq') ?? '0'), transitions: { live: transition('live'), preview: transition('preview') } };
}

function bindingsByPage(db: DatabaseSync, site: string): Map<string, { source: string; native_id: string }> {
  const out = new Map<string, { source: string; native_id: string }>();
  if (!hasTable(db, 'source_bindings')) return out;
  for (const row of db.prepare('SELECT source, native_id, page_id FROM source_bindings WHERE site = ?').all(site)) {
    if (isRecord(row) && typeof row.page_id === 'string' && typeof row.source === 'string' && typeof row.native_id === 'string') out.set(row.page_id, { source: row.source, native_id: row.native_id });
  }
  return out;
}

async function bytesOf(store: Pick<Store, 'get'>, key: string): Promise<Buffer> {
  const object = await store.get(key);
  if (object.status !== 'ok') throw new Error(`provenance: ${key} is missing from the store`);
  return object.body;
}

// Create-only; an existing object must have exactly these bytes.
async function putOnce(store: Pick<Store, 'get' | 'putCreateOnly'>, key: string, bytes: Uint8Array): Promise<void> {
  const put = await store.putCreateOnly(key, bytes, 'application/json');
  if (put.status === 'created') return;
  const existing = await bytesOf(store, key);
  if (!existing.equals(Buffer.from(bytes))) throw new Error(`provenance: ${key} already exists with other content`);
}

/**
 * Writes the provenance record (and, at the first time per channel, the
 * transition marker) for a release about to be committed. A no-op when this
 * database never initialized identity state. Call before the ref CAS.
 */
export async function writeProvenance({ store, db, site, channel, siteRelease, contentRelease, generation, known = () => undefined }: { store: Pick<Store, 'get' | 'putCreateOnly'>; db: DatabaseSync; site: string; channel: Channel; siteRelease: string; contentRelease: string; generation: number; /** W2: exact bytes this operation stored at a key with a successful create-only upload (its write receipt); otherwise the key is read back. */ known?: (key: string) => Buffer | undefined }): Promise<void> {
  const identity = provenanceIdentity(db, site);
  if (!identity) return;
  const prefix = prefixOf(channel);
  const bytesOrRead = async (key: string): Promise<Buffer> => {
    const receipt = known(key);
    if (receipt) {
      count('provenance.receipt');
      return receipt;
    }
    return bytesOf(store, key);
  };
  const srBytes = await bytesOrRead(`${prefix}site-releases/${siteRelease}.json`);
  const crBytes = await bytesOrRead(`${prefix}content-releases/${contentRelease}.json`);
  const parsed: unknown = JSON.parse(crBytes.toString('utf8'));
  // Content releases are content-addressed: never write a record over a changed manifest (also on rollback).
  if (contentReleaseIdOf(parsed) !== contentRelease) throw new Error(`provenance: ${prefix}content-releases/${contentRelease}.json does not match its content-addressed name; the manifest was changed, nothing is committed`);
  const entries = isRecord(parsed) && isRecord(parsed.entries) ? parsed.entries : {};
  const bound = bindingsByPage(db, site);
  const pages: ProvenanceRecord['pages'] = {};
  for (const entry of Object.values(entries)) {
    if (isRecord(entry) && typeof entry.page_id === 'string') pages[entry.page_id] = bound.get(entry.page_id) ?? null;
  }
  const record: ProvenanceRecord = {
    schema: PROVENANCE_SCHEMA,
    site,
    channel,
    site_release: siteRelease,
    generation,
    site_release_digest: digestBytes(srBytes),
    content_release: contentRelease,
    content_release_digest: digestBytes(crBytes),
    db_instance: identity.instance,
    ledger_seq: identity.seq,
    pages,
  };
  await putOnce(store, provenanceKey(channel, siteRelease), canonicalBytes(record));
  if (identity.transitions[channel] === null) {
    const marker: TransitionMarker = { schema: TRANSITION_SCHEMA, site, channel, from_generation: generation, db_instance: identity.instance };
    const put = await store.putCreateOnly(transitionKey(channel), canonicalBytes(marker), 'application/json');
    let from = generation;
    if (put.status === 'exists') {
      // Never move an existing marker; keep its generation.
      const existing: unknown = JSON.parse((await bytesOf(store, transitionKey(channel))).toString('utf8'));
      from = isRecord(existing) ? (integer(existing.from_generation) ?? generation) : generation;
    }
    setMeta(db, site, `provenance_from_${channel}`, String(from));
  }
}

// ---------------------------------------------------------------- verification

/** One release of a store read, as verification needs it. */
export interface ReleaseObservation {
  channel: Channel;
  site_release: string;
  generation: number;
  site_release_digest: string;
  content_release: string;
  content_release_digest: string;
  /** True when the content release's bytes hash to its (content-addressed) name. */
  content_release_valid: boolean;
  /** The parsed provenance object, or null when there is none. */
  provenance: unknown;
}

export type ProvenanceProblemCode = 'SOURCE_PROVENANCE_MISSING' | 'SOURCE_PROVENANCE_INVALID' | 'SOURCE_FOREIGN_STATE' | 'SOURCE_STATE_STALE' | 'SOURCE_IDENTITY_MISMATCH';

export interface ProvenanceProblem {
  code: ProvenanceProblemCode;
  message: string;
}

/**
 * Checks the releases of a store read against this database: every release
 * at or after the channel's transition generation needs a valid record bound
 * to its exact bytes, made by this database (not another one — FOREIGN_STATE,
 * not a later state of it — STATE_STALE, a restored older backup), with page
 * owners that agree with the ledger (IDENTITY_MISMATCH).
 */
export function checkProvenance({ site, releases, transitions, local, ledgerOwner }: { site: string; releases: readonly ReleaseObservation[]; transitions: Record<Channel, number | null>; local: { instance: string; seq: number; transitions: Record<Channel, number | null> }; ledgerOwner: (pageId: string) => string | null | undefined }): ProvenanceProblem[] {
  const problems: ProvenanceProblem[] = [];
  // The effective transition: the earlier of the database's and the store's marker; a disagreement is itself an error.
  const effective: Record<Channel, number | null> = { live: null, preview: null };
  for (const channel of ['live', 'preview'] as const) {
    const db = local.transitions[channel];
    const store = transitions[channel];
    if (db !== null && store === null) {
      problems.push({ code: 'SOURCE_PROVENANCE_MISSING', message: `the ${channel} provenance transition marker is missing from the store, although this database recorded it (generation ${db})` });
    } else if (db !== null && store !== null && db !== store) {
      problems.push({ code: 'SOURCE_PROVENANCE_INVALID', message: `the ${channel} provenance transition marker of the store (generation ${store}) disagrees with this database's copy (generation ${db})` });
    }
    effective[channel] = db !== null && store !== null ? Math.min(db, store) : (db ?? store);
  }
  for (const release of releases) {
    const from = effective[release.channel];
    const where = `${release.channel} release ${release.site_release} (generation ${release.generation})`;
    if (!release.content_release_valid) {
      problems.push({ code: 'SOURCE_PROVENANCE_INVALID', message: `${where}: its content release ${release.content_release} does not match its content-addressed name (the manifest was changed)` });
      continue;
    }
    if (from === null || release.generation < from) {
      if (release.provenance !== null) {
        // A record before the transition is still checked for the database it names.
        if (isRecord(release.provenance) && release.provenance.db_instance !== local.instance) problems.push({ code: 'SOURCE_FOREIGN_STATE', message: `${where} was published from another state database` });
      }
      continue;
    }
    const p = release.provenance;
    if (p === null) {
      problems.push({ code: 'SOURCE_PROVENANCE_MISSING', message: `${where} has no provenance record although provenance is required from generation ${from}` });
      continue;
    }
    if (!isRecord(p) || p.schema !== PROVENANCE_SCHEMA || p.site !== site || p.channel !== release.channel || p.site_release !== release.site_release || p.site_release_digest !== release.site_release_digest || p.content_release !== release.content_release || p.content_release_digest !== release.content_release_digest || typeof p.db_instance !== 'string' || integer(p.ledger_seq) === null || !isRecord(p.pages) || integer(p.generation) !== release.generation) {
      problems.push({ code: 'SOURCE_PROVENANCE_INVALID', message: `${where}: its provenance record does not match the release's exact content or its position in the chain` });
      continue;
    }
    if (p.db_instance !== local.instance) {
      problems.push({ code: 'SOURCE_FOREIGN_STATE', message: `${where} was published from another state database (${p.db_instance}); this database is ${local.instance}` });
      continue;
    }
    const seq = integer(p.ledger_seq) ?? 0;
    if (seq > local.seq) {
      problems.push({ code: 'SOURCE_STATE_STALE', message: `${where} was published by this database at ledger sequence ${seq}, but the database is at ${local.seq}: it was restored from an older backup` });
      continue;
    }
    for (const [pageId, owner] of Object.entries(p.pages)) {
      if (!isRecord(owner) || typeof owner.source !== 'string') continue;
      const known = ledgerOwner(pageId);
      if (known !== undefined && known !== null && known !== owner.source) {
        problems.push({ code: 'SOURCE_IDENTITY_MISMATCH', message: `${where}: page ${pageId} is recorded for source "${owner.source}" but the ledger owner is "${known}"` });
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------- store reader

/** At most this many releases per channel are walked (documented limit; beyond it new bindings are refused). */
export const MAX_CHAIN = 100_000;

export interface StorePage {
  page_id: string;
  path: string;
  channel: Channel;
  generation: number;
  current: boolean;
}

export interface StoreRead {
  heads: { live: { channel: 'live'; site_release: string; generation: number } | null; preview: { channel: 'preview'; site_release: string; generation: number } | null };
  pages: StorePage[];
  releases: ReleaseObservation[];
  transitions: Record<Channel, number | null>;
  error?: { code: 'SOURCE_HISTORY_LIMIT'; message: string };
}

function parse(bytes: Buffer): unknown {
  return JSON.parse(bytes.toString('utf8'));
}

/**
 * Reads a site's published releases: the live and preview chains from their
 * heads back to `stopAt` (exclusive; null = every rollback-reachable
 * release), each page with the generation of its own release, every
 * release's exact-content digests and provenance record, and the transition
 * markers. An absent bucket = nothing published; null when anything cannot be
 * read (an incomplete history is never complete); a chain longer than
 * `maxChain` is reported as SOURCE_HISTORY_LIMIT.
 */
export function storePagesReader(store: Pick<Store, 'get'>, site: string, { maxChain = MAX_CHAIN, records }: { maxChain?: number; records?: RecordOffer | null } = {}): (stopAt: { live: string | null; preview: string | null }) => Promise<StoreRead | null> {
  const raw = async (key: string): Promise<Buffer | null> => {
    const object = await store.get(key);
    return object.status === 'ok' ? object.body : null;
  };
  // One channel's chain, in its own order (marker, ref, then each release: site release, content
  // release, provenance). Returns its part of the read, null when anything cannot be read, or the
  // part plus the history-limit error.
  type ChannelRead = { heads: StoreRead['heads']; pages: StorePage[]; releases: ReleaseObservation[]; transition: number | null; error?: StoreRead['error'] };
  const readChannel = async (channel: Channel, stopAt: string | null): Promise<ChannelRead | null> => {
    const prefix = prefixOf(channel);
    const out: ChannelRead = { heads: { live: null, preview: null }, pages: [], releases: [], transition: null };
    const markerBytes = await raw(transitionKey(channel));
    const marker = markerBytes ? parse(markerBytes) : null;
    out.transition = isRecord(marker) ? integer(marker.from_generation) : null;
    const refBytes = await raw(`refs/${channel}.json`);
    if (!refBytes) return out;
    const ref = parse(refBytes);
    if (!isRecord(ref) || typeof ref.site_release !== 'string' || integer(ref.generation) === null) return null;
    const headGeneration = integer(ref.generation) ?? 0;
    if (channel === 'live') out.heads.live = { channel, site_release: ref.site_release, generation: headGeneration };
    else out.heads.preview = { channel, site_release: ref.site_release, generation: headGeneration };
    let generation = headGeneration;
    // Returns the parent id, or undefined when a record is missing.
    const visit = async (srId: string, current: boolean, observe: boolean): Promise<string | null | undefined> => {
      const srKey = `${prefix}site-releases/${srId}.json`;
      const srBytes = await raw(srKey);
      const release = srBytes ? parse(srBytes) : null;
      if (!srBytes || !isRecord(release) || typeof release.content_release !== 'string') return undefined;
      const crKey = `${prefix}content-releases/${release.content_release}.json`;
      const crBytes = await raw(crKey);
      const content = crBytes ? parse(crBytes) : null;
      if (!crBytes || !isRecord(content) || !isRecord(content.entries)) return undefined;
      const contentValid = contentReleaseIdOf(content) === release.content_release;
      // W2: this operation's later readers (the publisher) reuse these exact bytes instead of reading
      // them again — only well-formed records, and a content release only when its bytes hash to its name.
      records?.offer(srKey, srBytes);
      if (contentValid) records?.offer(crKey, crBytes);
      for (const [pagePath, entry] of Object.entries(content.entries)) {
        if (isRecord(entry) && typeof entry.page_id === 'string') out.pages.push({ page_id: entry.page_id, path: pagePath, channel, generation, current });
      }
      if (observe) {
        const provBytes = await raw(provenanceKey(channel, srId));
        out.releases.push({ channel, site_release: srId, generation, site_release_digest: digestBytes(srBytes), content_release: release.content_release, content_release_digest: digestBytes(crBytes), content_release_valid: contentValid, provenance: provBytes ? parse(provBytes) : null });
      }
      return typeof release.parent === 'string' ? release.parent : null;
    };
    let id: string | null = ref.site_release;
    let first = true;
    for (let walked = 0; id && id !== stopAt; walked += 1) {
      if (walked >= maxChain) {
        return { ...out, error: { code: 'SOURCE_HISTORY_LIMIT', message: `the ${channel} release history of site "${site}" is longer than ${maxChain} releases (the documented limit of the identity check)` } };
      }
      const parent = await visit(id, first, true);
      if (parent === undefined) return null;
      first = false;
      id = parent;
      generation -= 1; // every commit adds one release on top of its parent
    }
    // Nothing new since the last verification: the head is still read and checked (its entries are current).
    if (id === stopAt && id !== null && first && (await visit(id, true, true)) === undefined) return null;
    return out;
  };
  return async (stopAt) => {
    // W2: the live and preview chains are independent; they are read concurrently, each in its own
    // order, and both settle before anything is decided. The combined result is exactly what the
    // sequential read (live, then preview) returned: live's part first, a live failure or history
    // limit decides alone (the sequential read never reached preview then).
    const [live, preview] = await Promise.allSettled([readChannel('live', stopAt.live), readChannel('preview', stopAt.preview)]);
    const failure = [live, preview].find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failure) {
      const error: unknown = failure.reason;
      if (isRecord(error) && error.status === 404 && /NoSuchBucket/.test(String(error.message))) return { heads: { live: null, preview: null }, pages: [], releases: [], transitions: { live: null, preview: null } };
      return null;
    }
    const parts = [live, preview].map((r) => (r as PromiseFulfilledResult<ChannelRead | null>).value);
    const out: StoreRead = { heads: { live: null, preview: null }, pages: [], releases: [], transitions: { live: null, preview: null } };
    for (const [i, channel] of (['live', 'preview'] as const).entries()) {
      const part = parts[i];
      if (part === null || part === undefined) return null;
      out.transitions[channel] = part.transition;
      if (channel === 'live') out.heads.live = part.heads.live;
      else out.heads.preview = part.heads.preview;
      out.pages.push(...part.pages);
      out.releases.push(...part.releases);
      if (part.error) return { ...out, error: part.error };
    }
    return out;
  };
}

/** Receives exact record bytes a reader verified (src/publish/records.ts createOperationRecords). */
export interface RecordOffer {
  offer(key: string, bytes: Buffer): void;
}
