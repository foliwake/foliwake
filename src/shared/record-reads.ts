// How the requests of a server read release records: callers who ask for the same immutable record at the same time
// get one read and one parsed result, also through different handles of one store. References are read for each
// caller. Different records are not bounded together: a hundred large ones asked for at once are a hundred reads.
//
// The parsed record is the same object for all of them: never change it. A step that must see the store itself (a
// publication, the check of code that goes live) has a reader of its own.
import {
  type RawReader,
  type ReadsUnderWay,
  type RecordReader,
  createRawReader,
  isMutableKey,
  shareRead,
} from '@foliwake/versioned-repository/foliwake-records';
import { type Store, StoreError, storeIdentity } from '@foliwake/versioned-repository/store';

type Reads = Pick<Store, 'get'>;

/** Of stores that are known by their configuration: its identity and the key. */
const ofConfigurations: ReadsUnderWay = new Map();
/** Of any other store: only callers with the same object share. */
const ofObjects = new WeakMap<Reads, ReadsUnderWay>();

function underWayOf(store: Reads): ReadsUnderWay {
  const known = ofObjects.get(store) ?? new Map();
  ofObjects.set(store, known);
  return known;
}

function shareRecord<T>(store: Reads, key: string, read: () => Promise<T>): Promise<T> {
  if (isMutableKey(key)) return read();
  const identity = storeIdentity(store as Store);
  if (identity === null) return shareRead(underWayOf(store), key, read);
  return shareRead(ofConfigurations, `${identity}\0${key}`, read);
}

/** The raw reader of a store whose immutable records are shared while they are read. */
export const createSharedReader = (store: Reads): RawReader =>
  createRawReader(store, (key, read) => shareRecord(store, key, read));

/** The same as a record reader: the parsed record alone; a missing one, or one that is no JSON, is refused. */
export function createSharedRecordReader(store: Reads): RecordReader {
  const reader = createSharedReader(store);
  return async (key) => {
    const record = await reader.readRecord(key);
    if (record.status === 'missing') throw new StoreError('integrity', `Record ${key} is missing from the store`);
    if (record.status === 'invalid-json') throw record.error;
    return record.value;
  };
}
