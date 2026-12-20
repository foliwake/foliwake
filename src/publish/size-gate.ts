// The size gate of the release records (releases contract §4.1): before every commit, the canonical bytes of
// each record a delivery path reads whole are measured against the configured record budget. Over the budget,
// the commit is refused before `commit_pending`, so no reference moves. One exception lets an upgrade stop no
// existing site: while a channel has had no release under the gate, a site without collections on the release
// axis commits one release over the budget, with a warning. Every release written under the gate carries the
// stamp `size_gate`, so the evidence is in the store, shared by every publisher of the site.
import { WORKER_READ_LIMITS } from '@foliwake/origin/server';

import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type ContentReleaseRecord,
  type KeyPrefix,
  type SiteReleaseId,
  canonicalBytes,
  channelPrefix,
  contentReleaseKey,
  siteReleaseKey,
} from './records.js';

/** The default budget: the largest record a Worker reads whole (12 MiB, packages/origin/src/read-limits.ts). */
export const DEFAULT_MAX_RECORD_BYTES = WORKER_READ_LIMITS.maxObjectBytes;

/** The stamp every site release written under the gate carries (`size_gate` on the record). */
export const SIZE_GATE_STAMP = 1;

/** Sizes remembered by immutable key, so a rebase measures a reused record without reading it again. */
const REMEMBERED_SIZES = 64;

export interface MeasuredRecord {
  key: string;
  bytes: number;
}

/** A record over the budget, committed all the same: the channel's first release under the gate. */
export interface RecordSizeWarning {
  code: 'RELEASE_RECORD_TOO_LARGE';
  records: MeasuredRecord[];
  budget: number;
  entries: number;
  message: string;
}

/** What the gate measured before `commit_pending`, kept with the intent for recovery. */
export interface RecordGateEvidence {
  budget: number;
  records: MeasuredRecord[];
}

export type GateVerdict = 'pass' | 'warn' | 'refuse';

export interface GateFacts {
  overBudget: boolean;
  collectionsOnAxis: boolean;
  /** No release this intent builds on was written under the gate. */
  beforeTheGate: boolean;
}

/** What the gate does with a measured release. */
export function gateVerdict({ overBudget, collectionsOnAxis, beforeTheGate }: GateFacts): GateVerdict {
  if (!overBudget) return 'pass';
  if (collectionsOnAxis || !beforeTheGate) return 'refuse';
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

/** The releases an intent builds on: its channel's base and, for a preview, the live release it started from. */
function baseReleaseKeys(intent: PublishIntent): string[] {
  const keys: string[] = [];
  const add = (id: SiteReleaseId | null | undefined, prefix: KeyPrefix) => {
    if (id) keys.push(siteReleaseKey(id, prefix));
  };
  add(intent.base?.site_release, channelPrefix(intent.channel));
  if (intent.channel === 'preview') add(intent.live_base?.site_release, '');
  return keys;
}

/** Reads a record through the publisher's reader: a record this operation already read costs no request. */
type ReadRecord = PublisherCore['readStoredRecord'];

async function recordValue(readRecord: ReadRecord, own: OwnRecords, key: string): Promise<unknown> {
  const receipt = own?.get(key);
  return receipt ? JSON.parse(receipt.toString('utf8')) : readRecord(key);
}

const isObject = (value: unknown): value is object => value !== null && typeof value === 'object';

/** A site with collections on the release axis carries `collections` on its site release, for good. */
export function hasCollectionsOnAxis(siteRelease: unknown): boolean {
  return isObject(siteRelease) && 'collections' in siteRelease;
}

/** Whether a site release was written under the gate. */
export function carriesGateStamp(siteRelease: unknown): boolean {
  return isObject(siteRelease) && 'size_gate' in siteRelease;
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

/** Evidence measured under this budget for exactly this target. */
function evidenceHolds(intent: PublishIntent, budget: number): boolean {
  const evidence = intent.record_gate;
  if (!evidence || evidence.budget !== budget) return false;
  const keys = targetRecordKeys(intent);
  const measured = evidence.records.map(({ key }) => key);
  return measured.length === 2 && measured[0] === keys.siteRelease && measured[1] === keys.contentRelease;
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

  /** A record's canonical bytes: its upload receipt, a size remembered by key, else the record as stored. */
  async function measured(own: OwnRecords, key: string): Promise<MeasuredRecord> {
    const bytes = own?.get(key)?.length ?? sizes.get(key) ?? canonicalBytes(await readStoredRecord(key)).length;
    sizes.set(key, bytes);
    return { key, bytes };
  }

  async function measure(own: OwnRecords, intent: PublishIntent): Promise<MeasuredRecord[]> {
    const keys = targetRecordKeys(intent);
    return [await measured(own, keys.siteRelease), await measured(own, keys.contentRelease)];
  }

  async function beforeTheGate(intent: PublishIntent): Promise<boolean> {
    for (const key of baseReleaseKeys(intent)) if (carriesGateStamp(await readStoredRecord(key))) return false;
    return true;
  }

  async function factsOf(intent: PublishIntent, own: OwnRecords): Promise<GateFacts> {
    const siteRelease = await recordValue(readStoredRecord, own, targetRecordKeys(intent).siteRelease);
    const collectionsOnAxis = hasCollectionsOnAxis(siteRelease);
    return { overBudget: true, collectionsOnAxis, beforeTheGate: await beforeTheGate(intent) };
  }

  async function overBudget(intent: PublishIntent, own: OwnRecords, over: MeasuredRecord[]): Promise<void> {
    const verdict = gateVerdict(await factsOf(intent, own));
    const contentRelease = await recordValue(readStoredRecord, own, targetRecordKeys(intent).contentRelease);
    const entries = entryCount(contentRelease);
    const text = `${overText(over, budget, entries)}${ceilingNote(budget)}`;
    if (verdict === 'refuse') throw refusal(text);
    intent.record_size_warning = warning(over, budget, entries, text);
  }

  /**
   * Measures the target's records before `commit_pending` and keeps what it measured on the intent
   * (`record_gate`). Throws RELEASE_RECORD_TOO_LARGE when refused; a warning is kept on the intent
   * (`record_size_warning`) and returned with its result once committed.
   */
  async function checkRecordSizes(intent: PublishIntent, own: OwnRecords): Promise<void> {
    delete intent.record_size_warning;
    delete intent.record_gate;
    const records = await measure(own, intent);
    const over = records.filter(({ bytes }) => bytes > budget);
    if (over.length > 0) await overBudget(intent, own, over);
    intent.record_gate = { budget, records };
  }

  /**
   * Before recovery resends a reference write: the evidence kept with the intent, else the target measured
   * again (an intent from before the gate, or a changed budget). The refusal, or null; never throws one.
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
