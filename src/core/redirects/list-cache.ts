import type { z } from 'zod';
import { count } from '../../observability/timings.js';
import type { SiteReleaseRecord } from '../../publish/records.js';
import type { CredentialedSite } from '../../sites/config.js';
import type { CoreSite } from '../runtime.js';
import type { CoreContext } from '../trpc.js';
import { fingerprint, type Paging } from './page.js';
import type { changeSchema, rowSchema } from './rows.js';

type Item = z.output<typeof changeSchema> | z.output<typeof rowSchema>;
type Entry<T> = { rows: T[]; bytes: number };

function cost(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value)) + 128;
}

// Charge both sides, provenance and room for object and array overhead as each visible row is produced.
export function visibleRows<T = Item>() {
  const entry: Entry<T> = { rows: [], bytes: 0 };
  function add(row: T) {
    entry.bytes += cost(row);
    entry.rows.push(row);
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

export function listCache<T = Item>(budget = 16 * 1024 * 1024) {
  const cache = boundedResults(budget);
  return async (key: string, build: () => Promise<Entry<T>>) => {
    const hit = cache.get<Entry<T>>(key);
    if (hit) return hit.rows;
    const entry = await build();
    cache.keep(key, entry);
    return entry.rows;
  };
}

export function scope(ctx: CoreContext, site: CoreSite, config: CredentialedSite) {
  const { endpoint, bucket } = config.store;
  return fingerprint([site.id, site.org, endpoint, bucket, config.dbPath, site.privateValues, ctx.grant]);
}

export function version(sr: SiteReleaseRecord | undefined) {
  return sr && [sr.code_release, sr.content_release, sr.redirects];
}

const results = boundedResults(96 * 1024 * 1024);
type Operation = 'list' | 'review' | 'check' | 'rollback';
type Result = Entry<unknown> & { summary: object };

// Start each inspection against storage, including after repairs. Only continuations may use a finished result.
// Never keep source bytes, access decisions, request contexts or the releases themselves.
export async function paged<T extends Result>(
  operation: Operation,
  input: Paging,
  dependencies: unknown,
  build: () => Promise<T>,
  current?: (result: T) => Promise<boolean>,
) {
  const key = fingerprint([operation, dependencies]);
  const hit = input.cursor && results.get<T>(key);
  if (hit && (!current || (await current(hit)))) return hit;
  count('redirects.' + operation + '.computations');
  const result = await build();
  if (result.rows.length > (input.limit ?? 100)) {
    results.keep(key, { ...result, bytes: result.bytes + cost(result.summary) });
  }
  return result;
}
