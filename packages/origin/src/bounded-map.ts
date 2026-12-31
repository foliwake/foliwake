// The bounded map of the caches, and the rule by which they count release records: one definition, beside the records
// themselves (packages/versioned-repository/src/foliwake-records/record-memory.ts).
export {
  BoundedMap,
  HEAP_BYTES_PER_RECORD_BYTE,
  RECORD_CACHE_BYTES,
  createRecordCache,
  memoryOfRecord,
  memoryOfValue,
} from '@foliwake/versioned-repository/foliwake-records';
