import type { z } from 'zod';
import { count } from '../../observability/timings.js';
import type { SiteReleaseRecord } from '../../publish/records.js';
import type { CredentialedSite } from '../../sites/config.js';
import type { Grant } from '../grants.js';
import type { CoreSite } from '../runtime.js';
import { fingerprint, type Listed, type Paging, positionOf } from './page.js';
import type { changeSchema, rowSchema } from './rows.js';

type Item = z.output<typeof changeSchema> | z.output<typeof rowSchema>;

/** One visible row as JSON text: all a page needs, at a size that can be counted. The type names what it parses to. */
export type Kept<T> = Buffer & { readonly parsed?: T };
type Entry<T> = { rows: Kept<T>[]; bytes: number };

// Room for the holder of one text and its place in the list.
const OVERHEAD = 128;

function cost(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value)) + OVERHEAD;
}

// Size each visible row as it is produced, so even a very large list never needs a second pass.
export function visibleRows<T = Item>() {
  const entry: Entry<T> = { rows: [], bytes: 0 };
  function add(row: T) {
    const text: Kept<T> = Buffer.from(JSON.stringify(row));
    entry.bytes += text.length + OVERHEAD;
    entry.rows.push(text);
  }
  return { entry, add };
}

function boundedResults(budget: number) {
  const recent = new Map<string, { bytes: number }>();
  let used = 0;
  function forget(key: string) {
    const prior = recent.get(key);
    if (prior) used -= prior.bytes;
    recent.delete(key);
  }

  function keep<T extends { bytes: number }>(key: string, entry: T) {
    forget(key);
    if (entry.bytes > budget) return;
    recent.set(key, entry);
    used += entry.bytes;
    while (used > budget || recent.size > 4) forget(recent.keys().next().value!);
  }

  // Each caller owns its key namespace and stores just one result shape in it.
  function get<T extends { bytes: number }>(key: string) {
    const entry = recent.get(key) as T | undefined;
    if (entry) keep(key, entry);
    return entry;
  }
  return { get, keep };
}

/** Summaries of prefix rules by their inputs. The paged results below have their own budget. */
export function listCache<T = Item>(budget = 16 * 1024 * 1024) {
  const cache = boundedResults(budget);
  return async (key: string, build: () => Promise<{ rows: T[]; bytes: number }>) => {
    const hit = cache.get<{ rows: T[]; bytes: number }>(key);
    if (hit) return hit.rows;
    const entry = await build();
    cache.keep(key, entry);
    return entry.rows;
  };
}

/** Whose result it is: the site, its storage and state, what its texts hide and who asked. */
export function scope(ctx: { grant: Grant | null }, site: CoreSite, config: CredentialedSite) {
  const { endpoint, bucket } = config.store;
  return fingerprint([site.id, site.org, endpoint, bucket, config.dbPath, site.privateValues, ctx.grant]);
}

export function version(sr: SiteReleaseRecord | undefined) {
  return sr && [sr.code_release, sr.content_release, sr.redirects];
}

type Operation = 'list' | 'review' | 'check' | 'rollback';
type Built<T, S> = Entry<T> & { summary: S };
// The rows from position `from` on, as many as were kept, of `total`.
type Held<T, S> = Built<T, S> & { from: number; total: number };

function whole<T, S>(built: Built<T, S>): Held<T, S> {
  const bytes = built.bytes + cost(built.summary);
  return { ...built, bytes, from: 0, total: built.rows.length };
}

// A result over the budget keeps the rows from the requested position on, as many as fit.
// The pages inside that part need no new computation. The first page after it computes the next part.
function partFrom<T, S>(all: Held<T, S>, start: number, budget: number): Held<T, S> {
  if (all.bytes <= budget) return all;
  let bytes = cost(all.summary);
  let end = start;
  while (end < all.total && bytes + all.rows[end]!.length + OVERHEAD <= budget) {
    bytes += all.rows[end]!.length + OVERHEAD;
    end++;
  }
  return { ...all, rows: all.rows.slice(start, end), bytes, from: start };
}

function holds(held: Held<unknown, unknown>, start: number, limit: number) {
  const end = Math.min(start + limit, held.total);
  return start >= held.from && end <= held.from + held.rows.length;
}

function listed<T, S>({ rows, from, total, summary }: Held<T, S>): Listed<T> & { summary: S } {
  const parse = (text: Kept<T>) => JSON.parse(text.toString()) as T;
  const read = (start: number, end: number) => rows.slice(start - from, end - from).map(parse);
  return { summary, total, read };
}

/**
 * The finished results of paged inspections, at most four and `budget` bytes for all of them together.
 * A first page always computes, so a repaired or changed store is read again. Only a continuation takes a kept
 * result, and only under the same `dependencies`: they must name everything the visible rows depend on.
 * Kept are the visible rows as text and the summary. Never source bytes, records, decisions or a request.
 */
export function pagedResults(budget: number) {
  const results = boundedResults(budget);
  const running = new Map<string, Promise<unknown>>();

  // Callers that ask for the same thing at the same time wait for one computation. A failure is theirs alone.
  function once<R>(key: string, operation: Operation, build: () => Promise<R>) {
    const active = running.get(key) as Promise<R> | undefined;
    if (active) return active;
    count('redirects.' + operation + '.computations');
    const job = build().finally(() => running.delete(key));
    running.set(key, job);
    return job;
  }

  return async function paged<T, S>(
    operation: Operation,
    input: Paging,
    dependencies: unknown,
    build: () => Promise<Built<T, S>>,
  ) {
    const key = fingerprint([operation, dependencies]);
    const start = positionOf(input);
    const limit = input.limit ?? 100;
    const kept = input.cursor === undefined ? undefined : results.get<Held<T, S>>(key);
    if (kept && holds(kept, start, limit)) return listed(kept);
    const all = whole(await once(key, operation, build));
    // Without a second page there is nothing to continue.
    if (all.total > limit) {
      const part = partFrom(all, start, budget);
      if (part.rows.length) results.keep(key, part);
    }
    return listed(all);
  };
}

/** A result of 100,000 rows took 26 to 30 MiB with short addresses and 61 MiB with addresses of 86 characters. */
export const paged = pagedResults(96 * 1024 * 1024);
