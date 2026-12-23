// `epoch.json`, checked field by field before it is compared, digested or used to build a key
// (docs/contracts/media-catalog.md §2.2, §4.3): it names the current epoch and its opening.
import { CatalogIntegrityError, digestOf, isDigest, isEpochId, isSeq, sameKeys, shown } from '../rules/values.js';
import { EPOCH_KEY } from './keys.js';
import type { CatalogScope, EpochRecord } from './types.js';

const EPOCH_RECORD_KEYS = ['epoch', 'generation', 'opening', 'previous', 'schema', 'scope'];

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
