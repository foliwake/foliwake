// The release records the read broker decides by, read from its store under the signal of the request that asks
// (broker-signals.ts). The reference of live is never kept: a decision must not lag behind a publication.
import type { SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';
import type { GetResult, Store } from '@foliwake/versioned-repository/store';

import { redirectTables } from './redirect-lookup.js';
import { BoundedMap } from './bounded-map.js';
import { createSharedReads } from './broker-signals.js';
import { HEAP_BYTES_PER_RECORD_BYTE, type ReadLimits } from './read-limits.js';

/** The key of the reference of live. */
export const LIVE_REF = 'refs/live.json';

/** Records kept by a broker without limits. */
const RECORDS_KEPT = 500;

/** A read the broker does not make, or cannot decide on. */
export class ReadRefused extends Error {}

export interface BrokerRecords {
  table: ReturnType<typeof redirectTables>;
  /** An immutable record; one read at a time per key. Throws ReadRefused when it is missing. */
  readImmutable<T>(key: string): Promise<T>;
  /** The reference of live as stored now; null before the first publication. */
  readLiveRef(): Promise<SiteRefRecord | null>;
}

const parsed = (object: Extract<GetResult, { status: 'ok' }>): unknown => JSON.parse(object.body.toString('utf8'));

function costOfRecord(limits: ReadLimits | null, recordBytes: number): number {
  return limits ? recordBytes * HEAP_BYTES_PER_RECORD_BYTE : 1;
}

export function brokerRecords(store: Pick<Store, 'get'>, limits: ReadLimits | null, raw = store): BrokerRecords {
  // Release records never change, so they can be kept; eviction only costs another read.
  const immutableRecords = new BoundedMap<unknown>(limits?.recordCacheBytes ?? RECORDS_KEPT, () => 1);
  const sharedRecord = createSharedReads<unknown>();

  async function readAndKeepRecord(key: string): Promise<unknown> {
    const object = await store.get(key);
    if (object.status !== 'ok') throw new ReadRefused(`${key} is missing`);
    const record = parsed(object);
    immutableRecords.set(key, record, costOfRecord(limits, object.body.length));
    return record;
  }

  return {
    table: redirectTables(raw, immutableRecords, !!limits),
    // One read at a time per record: a burst of misses would otherwise hold one copy each.
    async readImmutable<T>(key: string): Promise<T> {
      if (immutableRecords.has(key)) return immutableRecords.get(key) as T;
      return (await sharedRecord(key, () => readAndKeepRecord(key))) as T;
    },
    async readLiveRef() {
      const object = await store.get(LIVE_REF);
      return object.status === 'ok' ? (parsed(object) as SiteRefRecord) : null;
    },
  };
}
