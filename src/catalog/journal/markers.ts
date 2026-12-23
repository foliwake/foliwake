// The two mutable records of the journal, checked field by field before they are compared, digested or used to
// build a key (docs/contracts/media-catalog.md §2, §2.2, §4.3): `epoch.json`, which names the current epoch and
// its opening, and the head of an epoch, which is only a hint of that epoch.
import { CatalogIntegrityError, digestOf, isDigest, isEpochId, isSeq, sameKeys, shown } from '../rules/values.js';
import { EPOCH_KEY, headKey } from './keys.js';
import type { CatalogScope, EpochRecord, HeadRecord } from './types.js';

const EPOCH_RECORD_KEYS = ['epoch', 'generation', 'opening', 'previous', 'schema', 'scope'];
const HEAD_KEYS = ['epoch', 'schema', 'seq', 'snapshot'];

function fail(problem: string): never {
  throw new CatalogIntegrityError(problem);
}

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isEpochOrNull = (value: unknown): boolean => value === null || isEpochId(value);

/** `catalog/v1/epoch.json` of this scope, checked (contract §2.2). */
export function checkEpochRecord(record: unknown, scope: CatalogScope): EpochRecord {
  if (!isObjectRecord(record) || record.schema !== 'catalog-epoch/1') fail(`${EPOCH_KEY}: unknown schema`);
  if (!sameKeys(record, EPOCH_RECORD_KEYS)) fail(`${EPOCH_KEY}: other fields than those of catalog-epoch/1`);
  if (!isObjectRecord(record.scope)) fail(`${EPOCH_KEY}: no scope`);
  if (digestOf(record.scope, EPOCH_KEY) !== digestOf(scope, 'the scope')) fail(`${EPOCH_KEY}: another scope`);
  const { epoch, previous, generation, opening } = record;
  if (!isEpochId(epoch) || !isEpochOrNull(previous) || !isSeq(generation)) fail(`${EPOCH_KEY}: bad fields`);
  if (!sameKeys(opening, ['entry', 'seq']) || !isSeq(opening.seq) || !isDigest(opening.entry)) {
    fail(`${EPOCH_KEY}: opening is not {seq, entry}`);
  }
  return record as unknown as EpochRecord;
}

/** A head record checked on its own: its schema, fields, epoch, a sequence and the reserved snapshot. */
export function checkHeadRecord(head: unknown, epoch: string): asserts head is HeadRecord {
  const key = headKey(epoch);
  if (!isObjectRecord(head) || head.schema !== 'catalog-head/1') fail(`${key}: unknown schema`);
  if (!sameKeys(head, HEAD_KEYS)) fail(`${key}: other fields than those of catalog-head/1`);
  if (head.epoch !== epoch) fail(`${key} names the epoch ${shown(head.epoch)}`);
  if (!isSeq(head.seq)) fail(`${key}: seq is not a sequence`);
  if (head.snapshot !== null) fail(`${key}: snapshot is reserved and must be null`);
}

/**
 * The head of the current epoch is a hint, but a hint of this epoch: its schema and epoch are its own, and it names
 * an entry the reader found, between the epoch's opening and its last entry (contract §2). An absent head is fine;
 * a present one, even a stored `null`, must be a head.
 */
export function checkHead(head: { present: boolean; record?: unknown }, epoch: string, first: number, last: number) {
  if (!head.present) return;
  checkHeadRecord(head.record, epoch);
  const key = headKey(epoch);
  if (head.record.seq > last) fail(`${key} names entry ${head.record.seq}, after the last`);
  if (head.record.seq < first) fail(`${key} names entry ${head.record.seq}, before the opening of its epoch`);
}

/** The head record of `epoch` at `seq`. */
export function headRecord(epoch: string, seq: number): HeadRecord {
  return { schema: 'catalog-head/1', epoch, seq, snapshot: null };
}
