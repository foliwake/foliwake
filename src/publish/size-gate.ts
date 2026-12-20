// The size gate of the release records (releases contract §4.1): before every commit, the canonical bytes of
// each record a delivery path reads whole are measured against the budget, the largest object a Worker reads
// whole. Over the budget, the commit is refused before `commit_pending`, so no reference moves. One exception
// lets an upgrade stop no existing site: the first operation under the gate on a site without collections on
// the release axis is committed with a warning.
import { WORKER_READ_LIMITS } from '@foliwake/origin/server';

import type { PublishIntent, PublisherDatabase } from './db.js';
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

/** The state database key that names the first operation measured by the gate. */
export const FIRST_GATED_OPERATION = 'size_gate_first_operation';

export interface MeasuredRecord {
  key: string;
  bytes: number;
}

/** A record over the budget, committed all the same: the first operation under the gate. */
export interface RecordSizeWarning {
  code: 'RELEASE_RECORD_TOO_LARGE';
  records: MeasuredRecord[];
  budget: number;
  entries: number;
  message: string;
}

export type GateVerdict = 'pass' | 'warn' | 'refuse';

export interface GateFacts {
  overBudget: boolean;
  collectionsOnAxis: boolean;
  firstGatedOperation: boolean;
}

/** What the gate does with a measured release. */
export function gateVerdict({ overBudget, collectionsOnAxis, firstGatedOperation }: GateFacts): GateVerdict {
  if (!overBudget) return 'pass';
  if (collectionsOnAxis || !firstGatedOperation) return 'refuse';
  return 'warn';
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

/**
 * A record as it is stored: the receipt of its upload, else its canonical bytes (records are stored as
 * canonical JSON, releases contract §5).
 */
async function recordBytes(readRecord: ReadRecord, own: OwnRecords, key: string): Promise<Buffer> {
  return own?.get(key) ?? Buffer.from(canonicalBytes(await readRecord(key)));
}

async function recordValue(readRecord: ReadRecord, own: OwnRecords, key: string): Promise<unknown> {
  const receipt = own?.get(key);
  return receipt ? JSON.parse(receipt.toString('utf8')) : readRecord(key);
}

/** A site with collections on the release axis carries `collections` on its site release, for good. */
export function hasCollectionsOnAxis(siteRelease: unknown): boolean {
  return siteRelease !== null && typeof siteRelease === 'object' && 'collections' in siteRelease;
}

function entryCount(contentRelease: unknown): number {
  return Object.keys((contentRelease as ContentReleaseRecord).entries).length;
}

/**
 * Whether `operationId` is the first operation the gate measured on this site. The first one to ask is
 * recorded, so its rebases and retries keep the answer, and no later operation gets it.
 */
export function isFirstGatedOperation(db: PublisherDatabase, operationId: string): boolean {
  const first = db.getMeta(FIRST_GATED_OPERATION);
  if (first === null) db.setMeta(FIRST_GATED_OPERATION, operationId);
  return first === null || first === operationId;
}

function overText(records: readonly MeasuredRecord[], budget: number, entries: number): string {
  const sizes = records.map(({ key, bytes }) => `${key} is ${bytes} bytes`).join('; ');
  return `${sizes}, over the budget of ${budget} bytes that a Worker reads whole (${entries} entries).`;
}

const WARNED =
  'This first release under the size gate is committed; the next release over the budget is refused. ' +
  'Remove pages before then.';
const REFUSED = 'Nothing was committed. Remove pages to bring the release under the budget.';

function refusal(text: string): PublishError {
  return new PublishError('RELEASE_RECORD_TOO_LARGE', `${text} ${REFUSED}`);
}

function warning(records: MeasuredRecord[], budget: number, entries: number, text: string): RecordSizeWarning {
  return { code: 'RELEASE_RECORD_TOO_LARGE', records, budget, entries, message: `${text} ${WARNED}` };
}

/** The gate of one publisher: `budget` bytes per record. */
export function recordSizeGate(
  { readStoredRecord, db }: Pick<PublisherCore, 'readStoredRecord' | 'db'>,
  budget: number,
) {
  async function measured(own: OwnRecords, key: string): Promise<MeasuredRecord> {
    return { key, bytes: (await recordBytes(readStoredRecord, own, key)).length };
  }

  async function measure(own: OwnRecords, keys: ReturnType<typeof targetRecordKeys>): Promise<MeasuredRecord[]> {
    const records = [await measured(own, keys.siteRelease), await measured(own, keys.contentRelease)];
    return records.filter(({ bytes }) => bytes > budget);
  }

  async function collectionsOnAxis(intent: PublishIntent, own: OwnRecords): Promise<boolean> {
    return hasCollectionsOnAxis(await recordValue(readStoredRecord, own, targetRecordKeys(intent).siteRelease));
  }

  async function verdictOf(intent: PublishIntent, own: OwnRecords, overBudget: boolean): Promise<GateVerdict> {
    const firstGatedOperation = isFirstGatedOperation(db, intent.operation_id);
    if (!overBudget) return 'pass';
    return gateVerdict({ overBudget, collectionsOnAxis: await collectionsOnAxis(intent, own), firstGatedOperation });
  }

  /**
   * Measures the target's records before `commit_pending`. Throws RELEASE_RECORD_TOO_LARGE when refused;
   * a warning is kept on the intent (`record_size_warning`) and returned with its result.
   */
  async function checkRecordSizes(intent: PublishIntent, own: OwnRecords): Promise<void> {
    delete intent.record_size_warning;
    const keys = targetRecordKeys(intent);
    const over = await measure(own, keys);
    const verdict = await verdictOf(intent, own, over.length > 0);
    if (verdict === 'pass') return;
    const entries = entryCount(await recordValue(readStoredRecord, own, keys.contentRelease));
    const text = overText(over, budget, entries);
    if (verdict === 'refuse') throw refusal(text);
    intent.record_size_warning = warning(over, budget, entries, text);
  }

  return { checkRecordSizes };
}
