// Named versions (overnight task 2026-10-25 §D): an optional human-readable
// name on one published website version (a committed live site release),
// e.g. "Before redesign". A name is a LABEL, nothing more: it is not a new
// release, branch, approval, schedule or retention guarantee.
//
// Storage: ONE separate per-site metadata object in the site's own bucket,
// `history/named-versions.json`, written only with the store's conditional
// writes (create-only when absent, If-Match on its ETag otherwise) — the same
// compare-and-swap primitive that guards refs/live.json. Nothing else is ever
// written: release records, content objects, the history chain, timestamps and
// the live/preview refs are untouched, so a failed or conflicting name write
// cannot change what is published.
//
// The object is also the index: the named-only view is one GET of it (the
// publication time recorded when the name was given is stored beside the name,
// copied from the proven history entry), never a chain or content walk.
//
// Concurrency: each named release carries an opaque random `revision`. A
// mutation states the revision it expects for THAT release (null: "it has no
// name"); a mismatch is a 409 NAME_CONFLICT carrying the current state. A lost
// race on the whole object (another release changed meanwhile) is retried
// after re-reading and re-checking the expectation, so changes to different
// releases never conflict and none is silently lost.
import { randomBytes } from 'node:crypto';

import { StoreError } from '../store/errors.js';
import type { Store, StoreToken } from '../store/types.js';
import type { HistoryEntry } from './chain.js';
import { SITE_RELEASE_PATTERN } from './chain.js';

export const NAMES_KEY = 'history/named-versions.json';
export const NAMES_FORMAT = 'foliwake.named-versions/1';
/** Longest name, in Unicode code points (after trimming). */
export const NAME_MAX_LENGTH = 120;
/** Most named versions per site (keeps the single index object small: ~300 B each). */
export const NAMES_MAX = 1000;
/** Upper bound of the serialized index object. */
export const NAMES_MAX_BYTES = 1024 * 1024;
export const NAMES_PAGE_DEFAULT = 50;
export const NAMES_PAGE_MAX = 200;
const WRITE_ATTEMPTS = 6;

/** One named version as stored and returned by the API. */
export interface NamedVersion {
  release: string;
  name: string;
  /** Opaque, random per change: the concurrency token of this release's name. */
  revision: string;
  /** When the name was last given or changed (ISO-8601 UTC). */
  namedAt: string;
  /** Publication (go-live) time of the release, copied from its history entry when first named. */
  liveFrom: string;
  timeQuality: 'exact' | 'approximate';
  event: HistoryEntry['event'];
}

interface NamesDocument {
  format: typeof NAMES_FORMAT;
  site: string;
  versions: Record<string, Omit<NamedVersion, 'release'>>;
}

/** A refusal of the named-versions API (turned into an ApiError by src/history/admin.ts). */
export class NameProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: { fields?: Record<string, string>; currentRevision?: string | null; current?: NamedVersion | null } = {},
  ) {
    super(message);
    this.name = 'NameProblem';
  }
}

// C0/C1 controls (incl. tab, newline, DEL), line/paragraph separators and
// bidirectional overrides/isolates (they can make a name display as other text).
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/** A valid display name (trimmed, NFC), or a 400 NAME_INVALID. */
export function validateName(raw: unknown): string {
  const invalid = (message: string) => new NameProblem(400, 'NAME_INVALID', message, { fields: { name: message } });
  if (typeof raw !== 'string') throw invalid('Enter a name for this version.');
  const name = raw.normalize('NFC').trim();
  if (name === '') throw invalid('Enter a name for this version.');
  if ([...name].length > NAME_MAX_LENGTH) throw invalid(`Use at most ${NAME_MAX_LENGTH} characters.`);
  if (FORBIDDEN.test(name)) throw invalid('Use a single line of ordinary text (no control or text-direction characters).');
  return name;
}

/** The expected revision of a mutation: a revision string, or null for "not named". Required. */
export function expectedRevision(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw === 'string' && /^nv_[0-9a-f]{24}$/.test(raw)) return raw;
  throw new NameProblem(400, 'BAD_REQUEST', 'State the revision you are changing: "expectedRevision" is the current revision of this version’s name, or null when it has none.');
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const EVENTS = new Set<HistoryEntry['event']>(['init', 'content_publish', 'unpublish', 'collection_withdraw', 'code_release', 'rollback_full', 'rollback_code', 'site_migration', 'unknown']);

function corrupt(detail: string): NameProblem {
  return new NameProblem(
    500,
    'NAMES_UNREADABLE',
    `The named-versions record (${NAMES_KEY}) cannot be used: ${detail}. Names are not shown and cannot be changed until it is repaired; the published history and website are not affected.`,
  );
}

function parseDocument(bytes: Buffer, site: string): NamesDocument {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw corrupt('it is not valid JSON');
  }
  const doc = value as Partial<NamesDocument> | null;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw corrupt('it is not an object');
  if (doc.format !== NAMES_FORMAT) throw corrupt(`unknown format ${JSON.stringify(doc.format)}`);
  // The object lives in this site's own bucket; a record naming another site is never used.
  if (doc.site !== site) throw corrupt(`it belongs to site ${JSON.stringify(doc.site)}`);
  if (!doc.versions || typeof doc.versions !== 'object' || Array.isArray(doc.versions)) throw corrupt('it has no version list');
  for (const [release, v] of Object.entries(doc.versions)) {
    const ok =
      SITE_RELEASE_PATTERN.test(release) &&
      v &&
      typeof v === 'object' &&
      typeof v.name === 'string' &&
      typeof v.revision === 'string' &&
      /^nv_[0-9a-f]{24}$/.test(v.revision) &&
      typeof v.namedAt === 'string' &&
      ISO.test(v.namedAt) &&
      typeof v.liveFrom === 'string' &&
      ISO.test(v.liveFrom) &&
      (v.timeQuality === 'exact' || v.timeQuality === 'approximate') &&
      EVENTS.has(v.event);
    if (!ok) throw corrupt(`the entry for ${release} is malformed`);
    try {
      if (validateName(v.name) !== v.name) throw new Error('not normalized');
    } catch {
      throw corrupt(`the name of ${release} is not a valid name`);
    }
  }
  return doc as NamesDocument;
}

const toVersion = (release: string, v: Omit<NamedVersion, 'release'>): NamedVersion => ({
  release,
  name: v.name,
  revision: v.revision,
  namedAt: v.namedAt,
  liveFrom: v.liveFrom,
  timeQuality: v.timeQuality,
  event: v.event,
});

/** Newest publication first; equal times by release ID (a stable order for duplicate names). */
function byPublication(a: NamedVersion, b: NamedVersion): number {
  const t = Date.parse(b.liveFrom) - Date.parse(a.liveFrom);
  return t !== 0 ? t : a.release < b.release ? -1 : a.release > b.release ? 1 : 0;
}

/** A change of the names record: the next document (null: nothing to write) and what the caller gets. */
type NamesChange<R> = (
  doc: NamesDocument,
) => Promise<{ next: NamesDocument | null; result: R; applied?: (doc: NamesDocument) => boolean }>;

export interface NamedVersionsOptions {
  site: string;
  store: Pick<Store, 'get' | 'putCreateOnly' | 'putIfMatch'>;
  now?: () => Date;
  /** Test hook: revision generator. */
  revision?: () => string;
  /**
   * Runs each change (its read, check and write) inside the site's state lease with the binding checked
   * (./names-lease.ts), like every other writer of the site's storage; absent: the change runs as it is.
   */
  lease?: <T>(change: () => Promise<T>) => Promise<T>;
}

/** The named versions of one site. */
export class NamedVersions {
  readonly site: string;
  readonly #store: NamedVersionsOptions['store'];
  readonly #now: () => Date;
  readonly #revision: () => string;
  readonly #lease: NonNullable<NamedVersionsOptions['lease']>;

  constructor({
    site,
    store,
    now = () => new Date(),
    revision = () => `nv_${randomBytes(12).toString('hex')}`,
    lease = (change) => change(),
  }: NamedVersionsOptions) {
    this.site = site;
    this.#store = store;
    this.#now = now;
    this.#revision = revision;
    this.#lease = lease;
  }

  async #read(): Promise<{ doc: NamesDocument; token: StoreToken | null }> {
    let got;
    try {
      got = await this.#store.get(NAMES_KEY);
    } catch (error) {
      if (error instanceof StoreError) throw new NameProblem(503, 'NAMES_UNREACHABLE', `The storage did not answer while reading the version names: ${error.message}`);
      throw error;
    }
    if (got.status !== 'ok') return { doc: { format: NAMES_FORMAT, site: this.site, versions: {} }, token: null };
    return { doc: parseDocument(got.body, this.site), token: got.token };
  }

  /** Every named version, newest publication first. One store read. */
  async all(): Promise<NamedVersion[]> {
    const { doc } = await this.#read();
    return Object.entries(doc.versions)
      .map(([release, v]) => toVersion(release, v))
      .sort(byPublication);
  }

  /** One page of the named versions (cursor: the release ID of the previous page's last entry). */
  async page({ cursor = null, limit = NAMES_PAGE_DEFAULT }: { cursor?: string | null; limit?: number } = {}): Promise<{ versions: NamedVersion[]; next: string | null; total: number }> {
    const size = Math.max(1, Math.min(NAMES_PAGE_MAX, Math.floor(limit) || NAMES_PAGE_DEFAULT));
    const all = await this.all();
    let start = 0;
    if (cursor !== null) {
      const at = all.findIndex((v) => v.release === cursor);
      if (at < 0) throw new RangeError('unknown cursor');
      start = at + 1;
    }
    const versions = all.slice(start, start + size);
    const more = all.length > start + size;
    return { versions, next: more ? (versions[versions.length - 1]?.release ?? null) : null, total: all.length };
  }

  /**
   * Gives `release` the name `name`, or renames it. `expected`: the revision
   * the caller saw (null: it had no name). `prove` returns the release's
   * history entry, or null when it is not a published version of this site;
   * it is consulted only for a release that has no name yet (membership of the
   * committed chain is append-only, so a named release stays published).
   */
  async set({ release, name, expected, prove }: { release: string; name: string; expected: string | null; prove: () => Promise<HistoryEntry | null> }): Promise<{ version: NamedVersion; changed: boolean }> {
    name = validateName(name);
    let entry: HistoryEntry | null | undefined;
    const revision = this.#revision();
    return this.#mutate<{ version: NamedVersion; changed: boolean }>(release, expected, async (doc) => {
      const current = doc.versions[release];
      if (current && current.name === name) return { next: null, result: { version: toVersion(release, current), changed: false } };
      let base: Pick<NamedVersion, 'liveFrom' | 'timeQuality' | 'event'>;
      if (current) base = current;
      else {
        if (entry === undefined) entry = await prove();
        if (!entry) throw new NameProblem(404, 'HISTORY_NOT_PUBLISHED', 'That release is not a published version of this site.');
        if (Object.keys(doc.versions).length >= NAMES_MAX) throw new NameProblem(422, 'NAMES_LIMIT', `This site already has ${NAMES_MAX} named versions; remove a name first.`);
        base = { liveFrom: entry.liveFrom, timeQuality: entry.timeQuality, event: entry.event };
      }
      const value = { name, revision, namedAt: this.#now().toISOString(), liveFrom: base.liveFrom, timeQuality: base.timeQuality, event: base.event };
      return { next: { ...doc, versions: { ...doc.versions, [release]: value } }, result: { version: toVersion(release, value), changed: true }, applied: (d: NamesDocument) => d.versions[release]?.revision === revision };
    });
  }

  /** Removes the name of `release` (history and content are untouched). */
  async remove({ release, expected }: { release: string; expected: string | null }): Promise<{ removed: boolean }> {
    if (expected === null) throw new NameProblem(400, 'BAD_REQUEST', 'State the revision of the name you are removing.');
    return this.#mutate(release, expected, async (doc) => {
      const { [release]: _gone, ...rest } = doc.versions;
      return { next: { ...doc, versions: rest }, result: { removed: true }, applied: (d: NamesDocument) => !(release in d.versions) };
    });
  }

  /** One change of the names record, inside the lease when there is one. */
  #mutate<R>(release: string, expected: string | null, change: NamesChange<R>): Promise<R> {
    return this.#lease(() => this.#mutateNow(release, expected, change));
  }

  async #mutateNow<R>(release: string, expected: string | null, change: NamesChange<R>): Promise<R> {
    if (!SITE_RELEASE_PATTERN.test(release)) throw new NameProblem(400, 'BAD_REQUEST', 'Malformed release ID.');
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const { doc, token } = await this.#read();
      const current = doc.versions[release];
      if ((current?.revision ?? null) !== expected) {
        throw new NameProblem(
          409,
          'NAME_CONFLICT',
          current ? `This version’s name was changed meanwhile; it is now “${current.name}”. Review it and try again.` : 'This version’s name was removed meanwhile. Review it and try again.',
          { currentRevision: current?.revision ?? null, current: current ? toVersion(release, current) : null },
        );
      }
      const { next, result, applied } = await change(doc);
      if (!next) return result;
      const bytes = Buffer.from(`${JSON.stringify(next, null, 1)}\n`);
      if (bytes.length > NAMES_MAX_BYTES) throw new NameProblem(422, 'NAMES_LIMIT', 'The version names of this site have reached their storage limit; remove a name first.');
      let outcome;
      try {
        outcome = token === null ? await this.#store.putCreateOnly(NAMES_KEY, bytes, 'application/json') : await this.#store.putIfMatch(NAMES_KEY, bytes, token, 'application/json');
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        // The response was lost or the write failed: decide from what is stored now.
        let after: NamesDocument | null = null;
        try {
          after = (await this.#read()).doc;
        } catch {
          after = null;
        }
        if (after && applied?.(after)) return result;
        throw new NameProblem(503, 'NAMES_WRITE_FAILED', `The name was not saved (${error.message}). Nothing else was changed; try again.`);
      }
      if (outcome.status === 'ok' || outcome.status === 'created') return result;
      // precondition_failed / exists / missing: another change to the object won the race; re-read and re-check.
    }
    throw new NameProblem(503, 'NAMES_BUSY', 'The version names are being changed by someone else right now; try again.');
  }
}
