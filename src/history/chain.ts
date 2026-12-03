// Published website history of one site (design note §1): the committed live
// site-release chain (refs/live.json → parent → …). Releases that were only
// prepared (failed, conflicting or superseded operations) and preview
// releases are never on it, and the bucket is never listed.
//
// Chain membership is append-only and site-release records are immutable, so
// every release proven on the chain is cached with its record; a request walks
// only from the current head down to the first release already known, plus
// the page it returns.
//
// Go-live times: the exact CAS body time (`committed_at`) recorded by the
// publisher in the site's state database (read-only, one indexed query per
// page); otherwise only the site release's `created_at` (its prepare time) is
// known and the entry is marked approximate.
import { existsSync } from 'node:fs';

import { type RawReader, type RawRecordResult, createRawReader } from '@foliwake/versioned-repository/foliwake-records';

import { LIVE_KEY, type SiteReleaseId, type SiteReleaseRecord, siteReleaseKey } from '../publish/records.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';

export const SITE_RELEASE_PATTERN = /^sr_[0-9a-f]{32}$/;
export const MAX_PAGE = 50;

/** Store state that makes a correct answer impossible right now. */
export class HistoryUnavailable extends Error {
  constructor(
    message: string,
    readonly problem: 'store-unreachable' | 'missing-record' | 'bad-record',
  ) {
    super(message);
    this.name = 'HistoryUnavailable';
  }
}

export type HistoryEvent = 'init' | 'content_publish' | 'unpublish' | 'code_release' | 'rollback_full' | 'rollback_code' | 'site_migration' | 'unknown';

/** One published version (a committed live site release). */
export interface HistoryEntry {
  release: string;
  site: string;
  contentRelease: string;
  codeRelease: string;
  event: HistoryEvent;
  /** As recorded on the site release (page IDs; empty for rollbacks and code publications). */
  pages: string[];
  rollbackTo: string | null;
  /** When it went live (ISO-8601 UTC): exact CAS time, or the prepare time when that is all that is known. */
  liveFrom: string;
  timeQuality: 'exact' | 'approximate';
  /** When the next version replaced it (null: still live). Same quality rules. */
  liveUntil: string | null;
  /** Who requested it, only when the publisher recorded it. */
  requestedBy: string | null;
  /** Position on the chain: 1 = first published version. */
  generation: number | null;
  current: boolean;
}

/** Recorded operation facts by operation ID (from the publisher's state database). */
export interface OperationFacts {
  committedAt: string | null;
  requestedBy: string | null;
  generation: number | null;
}

export type OperationLookup = (operationIds: string[]) => Promise<Map<string, OperationFacts>> | Map<string, OperationFacts>;

/** Read-only lookup in the publisher's state database (missing file or table: nothing known). */
export function stateDatabaseLookup(dbPath: string | null | undefined): OperationLookup {
  return async (ids) => {
    const out = new Map<string, OperationFacts>();
    if (!dbPath || ids.length === 0 || !existsSync(dbPath)) return out;
    const { DatabaseSync } = await import('node:sqlite');
    let db: InstanceType<typeof DatabaseSync> | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 5000;');
      if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'operations'").get()) return out;
      const rows = db.prepare(`SELECT operation_id, intent FROM operations WHERE operation_id IN (${ids.map(() => '?').join(',')}) AND state IN ('committed', 'invalidation_pending', 'done')`).all(...ids);
      for (const row of rows as Array<{ operation_id: unknown; intent: unknown }>) {
        let intent: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(String(row.intent));
          intent = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
        } catch {
          intent = null;
        }
        if (!intent || intent.channel !== 'live') continue;
        const target = intent.target && typeof intent.target === 'object' ? (intent.target as Record<string, unknown>) : null;
        out.set(String(row.operation_id), {
          committedAt: typeof intent.committed_at === 'string' ? intent.committed_at : null,
          requestedBy: typeof intent.requested_by === 'string' && intent.requested_by !== '' ? intent.requested_by : null,
          generation: target && typeof target.generation === 'number' ? target.generation : null,
        });
      }
      return out;
    } catch {
      return out; // unreadable state database: times stay approximate (reported as such)
    } finally {
      db?.close();
    }
  };
}

interface Ref {
  site_release: string;
  operation: string;
  committed_at: string;
  generation: number;
}

export interface SiteHistoryOptions {
  site: string;
  store: Pick<Store, 'get'>;
  lookup?: OperationLookup;
}

/** One site's published history (cached per instance). */
export class SiteHistory {
  readonly site: string;
  /** Raw reads (one GET per call, no cache of its own); the caches and error policy are this class's. */
  readonly #reader: RawReader;
  readonly #lookup: OperationLookup;
  /** Proven chain members → record (append-only: once on the committed chain, always on it). */
  readonly #records = new Map<string, SiteReleaseRecord>();
  /** Records read but not (yet) proven on the chain (e.g. a release looked up by ID). */
  readonly #seen = new Map<string, SiteReleaseRecord>();
  /** The chain walked so far: contiguous, newest first, starting at the current head. */
  #chain: string[] = [];
  /** Where the downward walk stopped on a missing or corrupt record (below `below`). */
  #broken: { below: string; message: string; problem: string } | null = null;
  /** Recorded operation facts, cached once found (immutable once committed). */
  readonly #facts = new Map<string, OperationFacts>();
  /** The whole chain down to its first release has been walked. */
  #complete = false;

  constructor({ site, store, lookup }: SiteHistoryOptions) {
    this.site = site;
    this.#reader = createRawReader(store);
    this.#lookup = lookup ?? (() => new Map());
  }

  // One record through the raw reader, with this class's error policy: a store failure is
  // store-unreachable, an absent record is undefined (the caller decides what that means), and
  // bytes that are not JSON are a bad-record.
  async #json(key: string, read: () => Promise<RawRecordResult>): Promise<unknown> {
    let got: RawRecordResult;
    try {
      got = await read();
    } catch (error) {
      if (error instanceof StoreError) throw new HistoryUnavailable(`store read failed for ${key}: ${error.message}`, 'store-unreachable');
      throw error;
    }
    if (got.status === 'missing') return undefined;
    if (got.status === 'invalid-json') throw new HistoryUnavailable(`${key} is not valid JSON`, 'bad-record');
    return got.value;
  }

  /** The current live ref, or null before the first publication. */
  async head(): Promise<Ref | null> {
    const ref = await this.#json(LIVE_KEY, () => this.#reader.readRefRecord('live'));
    if (ref === undefined) return null;
    const r = ref as Partial<Ref> | null;
    if (!r || typeof r.site_release !== 'string' || !SITE_RELEASE_PATTERN.test(r.site_release)) throw new HistoryUnavailable('refs/live.json does not name a site release', 'bad-record');
    return r as Ref;
  }

  // A site-release record (not yet proven on the chain), cached by ID: records are immutable.
  async #record(id: string): Promise<SiteReleaseRecord> {
    const known = this.#records.get(id) ?? this.#seen.get(id);
    if (known) return known;
    const value = await this.#json(siteReleaseKey(id as SiteReleaseId), () => this.#reader.readSiteReleaseRecord('live', id as SiteReleaseId));
    if (value === undefined) throw new HistoryUnavailable(`site release ${id} on the committed chain is missing`, 'missing-record');
    const sr = value as Partial<SiteReleaseRecord> | null;
    if (!sr || typeof sr !== 'object' || typeof sr.content_release !== 'string' || typeof sr.code_release !== 'string' || !('parent' in sr)) {
      throw new HistoryUnavailable(`site release ${id} is not a site-release record`, 'bad-record');
    }
    if (sr.site !== this.site) throw new HistoryUnavailable(`site release ${id} belongs to site ${JSON.stringify(sr.site)}`, 'bad-record');
    this.#seen.set(id, sr as SiteReleaseRecord);
    return sr as SiteReleaseRecord;
  }

  /**
   * Brings `#chain` (contiguous, newest first, from the current head) up to
   * date with `head`, reading only what is needed: new releases down to the
   * first one the previous chain already holds (then the rest is reused), or
   * at most `need` releases when they do not connect yet. Never walks further.
   */
  async #sync(head: Ref | null, need: number): Promise<void> {
    if (!head) {
      this.#chain = [];
      this.#broken = null;
      return;
    }
    if (this.#chain[0] === head.site_release) return;
    const fresh: string[] = [];
    const inFresh = new Set<string>();
    const oldIndex = new Map(this.#chain.map((id, i) => [id, i]));
    let id: string | null = head.site_release;
    let broken: { below: string; message: string; problem: string } | null = null;
    while (id) {
      if (oldIndex.has(id)) {
        // Connected: reuse the previous chain from here (and its break, if any).
        this.#chain = [...fresh, ...this.#chain.slice(oldIndex.get(id))];
        return;
      }
      if (fresh.length >= need) break;
      try {
        if (inFresh.has(id)) throw new HistoryUnavailable(`site release chain has a cycle at ${id}`, 'bad-record');
        if (!SITE_RELEASE_PATTERN.test(id)) throw new HistoryUnavailable(`invalid site release id ${id} on the chain`, 'bad-record');
        const sr = await this.#record(id);
        this.#records.set(id, sr); // reached from the committed ref: proven
        fresh.push(id);
        inFresh.add(id);
        id = sr.parent;
      } catch (error) {
        // The head itself must be readable; below it, a bad record is a break, not a denial.
        if (!(error instanceof HistoryUnavailable) || error.problem === 'store-unreachable' || fresh.length === 0) throw error;
        broken = { below: fresh[fresh.length - 1] as string, message: error.message, problem: error.problem };
        break;
      }
    }
    this.#chain = fresh;
    this.#broken = broken;
    this.#complete = id === null && broken === null;
  }

  /**
   * Extends `#chain` downward until it holds `count` releases, `stop` says
   * so, or the first release is reached. A missing or corrupt record ends the
   * extension there (recorded in `#broken`); what was proven stays usable.
   */
  async #extend(count: number, stop: (sr: SiteReleaseRecord, id: string) => boolean = () => false): Promise<void> {
    const inChain = new Set(this.#chain);
    while (this.#chain.length < count && !this.#complete && !this.#broken) {
      const last = this.#chain[this.#chain.length - 1];
      const parent = last ? (this.#records.get(last) as SiteReleaseRecord).parent : null;
      if (!parent) {
        this.#complete = true;
        return;
      }
      try {
        if (inChain.has(parent)) throw new HistoryUnavailable(`site release chain has a cycle at ${parent}`, 'bad-record');
        if (!SITE_RELEASE_PATTERN.test(parent)) throw new HistoryUnavailable(`invalid site release id ${parent} on the chain`, 'bad-record');
        const sr = await this.#record(parent);
        this.#records.set(parent, sr);
        this.#chain.push(parent);
        inChain.add(parent);
        if (stop(sr, parent)) return;
      } catch (error) {
        if (!(error instanceof HistoryUnavailable) || error.problem === 'store-unreachable') throw error;
        this.#broken = { below: last as string, message: error.message, problem: error.problem };
        return;
      }
    }
  }

  /** True when `release` is a committed live version of this site (a published-history entry). */
  async isPublished(release: string): Promise<boolean> {
    return (await this.#locate(release)).index >= 0;
  }

  // Index of `release` in the chain (-1: not a published version). Reads at
  // most down to the first release prepared before it (prepare times never
  // increase going down the chain), not the whole history.
  async #locate(release: string): Promise<{ index: number; head: Ref | null }> {
    if (!SITE_RELEASE_PATTERN.test(release)) return { index: -1, head: null };
    const head = await this.head();
    await this.#sync(head, 1);
    const at = this.#chain.indexOf(release);
    if (at >= 0) return { index: at, head };
    if (this.#complete) return { index: -1, head };
    // Unknown so far: its own record bounds the search (absent → never published).
    let own: SiteReleaseRecord;
    try {
      own = await this.#record(release);
    } catch (error) {
      if (error instanceof HistoryUnavailable && error.problem !== 'store-unreachable') return { index: -1, head };
      throw error;
    }
    const bound = Date.parse(own.created_at);
    await this.#extend(Number.MAX_SAFE_INTEGER, (sr, id) => id === release || (Number.isFinite(bound) && Date.parse(sr.created_at) < bound));
    const found = this.#chain.indexOf(release);
    if (found >= 0) return { index: found, head };
    if (this.#broken && !(Number.isFinite(bound) && this.#chain.some((id) => Date.parse((this.#records.get(id) as SiteReleaseRecord).created_at) < bound))) {
      throw new HistoryUnavailable(`cannot prove whether ${release} was published: ${this.#broken.message}`, this.#broken.problem === 'bad-record' ? 'bad-record' : 'missing-record');
    }
    return { index: -1, head };
  }

  /** The record of a proven member (call isPublished first). */
  record(release: string): SiteReleaseRecord | undefined {
    return this.#records.get(release);
  }

  async #factsFor(ids: string[]): Promise<void> {
    const ops = ids.map((id): string | undefined => this.#records.get(id)?.operation?.id).filter((op): op is string => typeof op === 'string' && !this.#facts.has(op));
    if (ops.length === 0) return;
    const found = await this.#lookup(ops);
    for (const [op, facts] of found) if (facts.committedAt) this.#facts.set(op, facts);
  }

  #liveFrom(id: string, head: Ref | null): { at: string; quality: 'exact' | 'approximate' } {
    const sr = this.#records.get(id) as SiteReleaseRecord;
    if (head && head.site_release === id && typeof head.committed_at === 'string') return { at: head.committed_at, quality: 'exact' };
    const facts = this.#facts.get(sr.operation?.id ?? '');
    if (facts?.committedAt) return { at: facts.committedAt, quality: 'exact' };
    return { at: sr.created_at, quality: 'approximate' };
  }

  #entry(index: number, head: Ref | null): HistoryEntry {
    const id = this.#chain[index] as string;
    const sr = this.#records.get(id) as SiteReleaseRecord;
    const from = this.#liveFrom(id, head);
    const child = index > 0 ? (this.#chain[index - 1] as string) : null;
    const until = child ? this.#liveFrom(child, head) : null;
    const facts = this.#facts.get(sr.operation?.id ?? '');
    const kind = sr.operation?.kind;
    const event: HistoryEvent = sr.parent === null ? 'init' : kind === 'content_publish' || kind === 'unpublish' || kind === 'code_release' || kind === 'rollback_full' || kind === 'rollback_code' || kind === 'site_migration' ? kind : 'unknown';
    return {
      release: id,
      site: sr.site,
      contentRelease: sr.content_release,
      codeRelease: sr.code_release,
      event,
      pages: Array.isArray(sr.operation?.pages) ? [...sr.operation.pages] : [],
      rollbackTo: typeof sr.rollback_to === 'string' ? sr.rollback_to : null,
      liveFrom: from.at,
      timeQuality: from.quality === 'exact' && (!until || until.quality === 'exact') ? 'exact' : 'approximate',
      liveUntil: until ? until.at : null,
      requestedBy: facts?.requestedBy ?? null,
      generation: facts?.generation ?? null,
      current: head?.site_release === id,
    };
  }

  /**
   * One page of the history, newest first. `cursor`: the last release of the
   * previous page (must be a proven member). Returns the next cursor or null,
   * and `incomplete` when older history could not be read (missing or corrupt
   * record): the entries above it are still returned.
   */
  async page({ cursor = null, limit = 20 }: { cursor?: string | null; limit?: number } = {}): Promise<{ entries: HistoryEntry[]; next: string | null; head: string | null; incomplete: string | null }> {
    const size = Math.max(1, Math.min(MAX_PAGE, Math.floor(limit) || 20));
    const head = await this.head();
    await this.#sync(head, size + 1);
    if (!head) return { entries: [], next: null, head: null, incomplete: null };
    let start = 0;
    if (cursor !== null) {
      const at = this.#chain.indexOf(cursor);
      if (at < 0) {
        if (!this.#records.has(cursor)) throw new RangeError('unknown cursor');
        // A proven member no longer on the synced chain prefix: reach it again (cached records, no store reads).
        await this.#extend(Number.MAX_SAFE_INTEGER, (_sr, id) => id === cursor);
        if (this.#chain.indexOf(cursor) < 0) throw new RangeError('unknown cursor');
      }
      start = this.#chain.indexOf(cursor) + 1;
    }
    // One more than the page: tells whether there is a next page.
    await this.#extend(start + size + 1);
    const indexes: number[] = [];
    for (let i = start; i < Math.min(this.#chain.length, start + size); i += 1) indexes.push(i);
    const ids = indexes.map((i) => this.#chain[i] as string);
    await this.#factsFor([...ids, ...(start > 0 ? [this.#chain[start - 1] as string] : [])]);
    const more = this.#chain.length > start + size;
    const lastShown = ids[ids.length - 1];
    const brokenHere = this.#broken !== null && !more && lastShown === this.#broken.below;
    return {
      entries: indexes.map((i) => this.#entry(i, head)),
      next: more && lastShown ? lastShown : null,
      head: head.site_release,
      incomplete: brokenHere ? `Older history could not be read: ${this.#broken?.message}` : null,
    };
  }

  /** The proven entry of a release (null: not a published version of this site). */
  async entry(release: string): Promise<HistoryEntry | null> {
    const { index: at, head } = await this.#locate(release);
    if (at < 0) return null;
    await this.#factsFor([release, ...(at > 0 ? [this.#chain[at - 1] as string] : [])]);
    return this.#entry(at, head);
  }

  /**
   * The version that was live at `time` (design note §1): the newest entry
   * whose go-live time is ≤ time. Walks newest-first and stops at the first
   * match. `approximate` is set when any go-live time it relied on was not
   * recorded exactly.
   */
  async liveAt(time: Date): Promise<{ entry: HistoryEntry | null; approximate: boolean; reason: string | null }> {
    const t = time.getTime();
    if (!Number.isFinite(t)) throw new RangeError('invalid time');
    let cursor: string | null = null;
    let approximate = false;
    for (;;) {
      const { entries, next, incomplete } = await this.page({ cursor, limit: MAX_PAGE });
      for (const entry of entries) {
        if (entry.timeQuality === 'approximate') approximate = true;
        if (Date.parse(entry.liveFrom) <= t) return { entry, approximate, reason: null };
      }
      if (incomplete) throw new HistoryUnavailable(incomplete, 'missing-record');
      if (!next) return { entry: null, approximate, reason: entries.length || cursor ? 'No version of this site was published at that time.' : 'This site has not been published yet.' };
      cursor = next;
    }
  }
}
