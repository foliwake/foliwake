// One step of the committed live chain (chain.ts): the checks of a link before it is followed, and the read of a
// site-release record with the history's error policy. Shared by SiteHistory and the inspector's bounded walk
// (src/inspect/walk-chain.ts), so both prove membership by the same rules.
import type { RawRecordResult } from '@foliwake/versioned-repository/foliwake-records';

import type { SiteReleaseRecord } from '../publish/records.js';
import { StoreError } from '../store/errors.js';

export const SITE_RELEASE_PATTERN = /^sr_[0-9a-f]{32}$/;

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

/**
 * Before a link to `id` is followed: a release already on the walked part is a cycle, and an ID that is not a site
 * release ID is a bad record.
 */
export function checkChainLink(id: string, walked: ReadonlySet<string>): void {
  if (walked.has(id)) throw new HistoryUnavailable(`site release chain has a cycle at ${id}`, 'bad-record');
  if (!SITE_RELEASE_PATTERN.test(id)) {
    throw new HistoryUnavailable(`invalid site release id ${id} on the chain`, 'bad-record');
  }
}

/**
 * One record through a raw read, with the history's error policy: a store failure is store-unreachable, an absent
 * record is undefined (the caller decides what that means), and bytes that are not JSON are a bad-record.
 */
export async function readChainJson(key: string, read: () => Promise<RawRecordResult>): Promise<unknown> {
  let got: RawRecordResult;
  try {
    got = await read();
  } catch (error) {
    if (error instanceof StoreError) {
      throw new HistoryUnavailable(`store read failed for ${key}: ${error.message}`, 'store-unreachable');
    }
    throw error;
  }
  if (got.status === 'missing') return undefined;
  if (got.status === 'invalid-json') throw new HistoryUnavailable(`${key} is not valid JSON`, 'bad-record');
  return got.value;
}

/** The site-release record of `id` on `site`'s chain, from what was read (undefined: absent). */
export function chainRecordOf(id: string, value: unknown, site: string): SiteReleaseRecord {
  if (value === undefined) {
    throw new HistoryUnavailable(`site release ${id} on the committed chain is missing`, 'missing-record');
  }
  const sr = value as Partial<SiteReleaseRecord> | null;
  const shaped =
    !!sr &&
    typeof sr === 'object' &&
    typeof sr.content_release === 'string' &&
    typeof sr.code_release === 'string' &&
    'parent' in sr;
  if (!shaped) throw new HistoryUnavailable(`site release ${id} is not a site-release record`, 'bad-record');
  if (sr.site !== site) {
    throw new HistoryUnavailable(`site release ${id} belongs to site ${JSON.stringify(sr.site)}`, 'bad-record');
  }
  return sr as SiteReleaseRecord;
}
