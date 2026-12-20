// The size gate of the release records (releases contract §4.1): before every commit, the canonical bytes of
// each record a delivery path reads whole are measured against the configured record budget. Over the budget,
// the commit is refused before `commit_pending`, so no reference moves. There is no exception: under the beta
// rule (no legacy, no mixed-version paths), tabular-data Q24's warning in a site's first release is not built.
import { WORKER_READ_LIMITS } from '@foliwake/origin/server';

import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type ContentReleaseRecord,
  canonicalBytes,
  channelPrefix,
  contentReleaseKey,
  siteReleaseKey,
} from './records.js';

/** The default budget: the largest record a Worker reads whole (12 MiB, packages/origin/src/read-limits.ts). */
export const DEFAULT_MAX_RECORD_BYTES = WORKER_READ_LIMITS.maxObjectBytes;

/** Sizes remembered by immutable key, so a rebase measures a reused record without reading it again. */
const REMEMBERED_SIZES = 64;

export interface MeasuredRecord {
  key: string;
  bytes: number;
}

/** What the gate measured before `commit_pending`, kept with the intent for recovery. */
export interface RecordGateEvidence {
  budget: number;
  records: MeasuredRecord[];
}

/** Exact bytes of the records this operation uploaded itself (receipts.ts), by key. */
export type OwnRecords = ReadonlyMap<string, Buffer> | undefined;

/** The site release and the content release the target names, under the channel's prefix. */
export function targetRecordKeys(intent: PublishIntent): { siteRelease: string; contentRelease: string } {
  const target = required(intent.target, 'target', intent);
  const prefix = channelPrefix(intent.channel);
  return {
    siteRelease: siteReleaseKey(target.site_release, prefix),
    contentRelease: contentReleaseKey(target.content_release, prefix),
  };
}

/** Reads a record through the publisher's reader: a record this operation already read costs no request. */
type ReadRecord = PublisherCore['readStoredRecord'];

async function recordValue(readRecord: ReadRecord, own: OwnRecords, key: string): Promise<unknown> {
  const receipt = own?.get(key);
  return receipt ? JSON.parse(receipt.toString('utf8')) : readRecord(key);
}

function entryCount(contentRelease: unknown): number {
  return Object.keys((contentRelease as ContentReleaseRecord).entries).length;
}

function overText(records: readonly MeasuredRecord[], budget: number, entries: number): string {
  const sizes = records.map(({ key, bytes }) => `${key} is ${bytes} bytes`).join('; ');
  return `${sizes}, over the configured record budget of ${budget} bytes (${entries} entries).`;
}

/** The Worker's ceiling, named only when the budget is that ceiling. */
function ceilingNote(budget: number): string {
  return budget === WORKER_READ_LIMITS.maxObjectBytes ? ' A Worker reads no larger record whole.' : '';
}

const REFUSED = 'Nothing was committed. Remove pages to bring the release under the budget.';

function refusal(text: string): PublishError {
  return new PublishError('RELEASE_RECORD_TOO_LARGE', `${text} ${REFUSED}`);
}

/** Evidence measured under this budget for exactly this target. */
function evidenceHolds(intent: PublishIntent, budget: number): boolean {
  const evidence = intent.record_gate;
  if (!evidence || evidence.budget !== budget) return false;
  const keys = targetRecordKeys(intent);
  const [siteRelease, contentRelease, ...rest] = evidence.records;
  if (!siteRelease || !contentRelease || rest.length > 0) return false;
  if (siteRelease.key !== keys.siteRelease || contentRelease.key !== keys.contentRelease) return false;
  return evidence.records.every(({ bytes }) => isByteCount(bytes) && bytes <= budget);
}

/** A size as a measurement records it: a non-negative safe integer. */
function isByteCount(bytes: unknown): bytes is number {
  return Number.isSafeInteger(bytes) && (bytes as number) >= 0;
}

/** Sizes an earlier attempt of the intent measured, by immutable key (a rebase may reuse a record). */
function earlierSizes(intent: PublishIntent): ReadonlyMap<string, number> {
  const records = intent.record_gate?.records ?? [];
  return new Map(records.filter(({ bytes }) => isByteCount(bytes)).map(({ key, bytes }) => [key, bytes]));
}

/** Remembers sizes by immutable key, a bounded number of them. */
function sizeMemory() {
  const sizes = new Map<string, number>();
  return {
    get: (key: string) => sizes.get(key),
    set(key: string, bytes: number) {
      if (sizes.size >= REMEMBERED_SIZES) sizes.delete(sizes.keys().next().value as string);
      sizes.set(key, bytes);
    },
  };
}

/** The gate of one publisher: `budget` bytes per record. */
export function recordSizeGate(
  { readStoredRecord, db }: Pick<PublisherCore, 'readStoredRecord' | 'db'>,
  budget: number,
) {
  const sizes = sizeMemory();

  /**
   * A record's canonical bytes: its upload receipt, a size remembered by key, a size an earlier attempt of the
   * intent measured (a recovering publisher remembers none), else the record as stored.
   */
  async function measured(own: OwnRecords, earlier: ReadonlyMap<string, number>, key: string) {
    const known = own?.get(key)?.length ?? sizes.get(key) ?? earlier.get(key);
    const bytes = known ?? canonicalBytes(await readStoredRecord(key)).length;
    sizes.set(key, bytes);
    return { key, bytes };
  }

  async function measure(own: OwnRecords, intent: PublishIntent): Promise<MeasuredRecord[]> {
    const keys = targetRecordKeys(intent);
    const earlier = earlierSizes(intent);
    return [await measured(own, earlier, keys.siteRelease), await measured(own, earlier, keys.contentRelease)];
  }

  async function refusalOf(intent: PublishIntent, own: OwnRecords, over: MeasuredRecord[]): Promise<PublishError> {
    const contentRelease = await recordValue(readStoredRecord, own, targetRecordKeys(intent).contentRelease);
    return refusal(`${overText(over, budget, entryCount(contentRelease))}${ceilingNote(budget)}`);
  }

  /**
   * Measures the target's records before `commit_pending` and keeps what it measured on the intent
   * (`record_gate`). Throws RELEASE_RECORD_TOO_LARGE when a record is over the budget.
   */
  async function checkRecordSizes(intent: PublishIntent, own: OwnRecords): Promise<void> {
    const records = await measure(own, intent);
    delete intent.record_gate;
    const over = records.filter(({ bytes }) => bytes > budget);
    if (over.length > 0) throw await refusalOf(intent, own, over);
    intent.record_gate = { budget, records };
  }

  /**
   * Before recovery resends a reference write: the evidence kept with the intent, else the target measured
   * again (an intent never measured, or a changed budget). The refusal, or null; never throws one.
   */
  async function recoveryRefusal(intent: PublishIntent): Promise<PublishError | null> {
    if (evidenceHolds(intent, budget)) return null;
    try {
      await checkRecordSizes(intent, undefined);
    } catch (error) {
      if (error instanceof PublishError) return error;
      throw error;
    }
    db.saveIntentBody(intent);
    return null;
  }

  return { checkRecordSizes, recoveryRefusal };
}
