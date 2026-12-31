// The object-store port and the adapters without external dependencies.
// The S3 adapter is its own subpath (./store/s3), so importing this one never loads aws4fetch.
export { checkStoreCapabilities, probeKeys, type CapabilityReport } from './capabilities.js';
export {
  DEFAULT_CAPABILITY_TTL_MS,
  MAX_CAPABILITY_TTL_MS,
  MAX_ENTRIES,
  capabilityCacheStats,
  capabilityTtlMs,
  clearCapabilityCache,
  configIdentity,
  ensureStoreCapabilities,
  fetchIdentity,
  invalidateStoreCapabilities,
  setStoreIdentity,
  storeIdentity,
  type EnsureOptions,
  type EnsuredCapabilities,
  type StoreConfigFields,
} from './capability-cache.js';
export { DEFAULT_SESSION_LIFETIME_MS, MAX_SESSION_LIFETIME_MS, withCapabilitySession } from './capability-session.js';
export { readBounded, type BoundedReadOptions, type BoundedReads } from './bounded-read.js';
export {
  closedByteRange,
  contentRangeOf,
  normalizedByteRange,
  resolveByteRange,
  type ByteRangeAnswer,
} from './byte-ranges.js';
export { MultipartUploadGone, StoreError, type StoreErrorKind } from './errors.js';
export {
  createImmutable,
  putImmutable,
  putImmutableStream,
  requireSameStored,
  type StreamSource,
} from './immutable.js';
export { onStoreIntegrityFailure, reportStoreIntegrityFailure } from './integrity-events.js';
export {
  checkStoredBytes,
  checkStoredStream,
  contentEtag,
  forgetContentEtags,
  knownContentEtag,
  rememberContentEtag,
  rememberEtagOf,
  type StoredBytes,
} from './stored-bytes.js';
export { cancelQuietly, guardedBody, type GuardedBody } from './stream-body.js';
export {
  KEY_CLASSES,
  STORE_OPS,
  createStoreMetrics,
  keyClass,
  opName,
  recordBackoff,
  recordLogical,
  recordPhysical,
  type KeyClass,
  type LogicalEvent,
  type PhysicalEvent,
  type StoreMetrics,
  type StoreMetricsSnapshot,
  type StoreOp,
} from './metrics.js';
export { createMemoryStore, type Fault, type MemoryStore } from './memory.js';
export { createPrefixedStore, prefixedPlace, type PrefixedStore } from './prefixed.js';
export { storePlace, type StorePlace } from './store-place.js';
export { s3EndpointProblem } from './s3-address.js';
export { hasMultipart } from './types.js';
export type {
  BoundedReadResult,
  ConditionalGetResult,
  MultipartStore,
  StoredPart,
  GetResult,
  HeadResult,
  PutCreateOnlyResult,
  PutIfMatchResult,
  Store,
  StoreCallOptions,
  StoreToken,
  StreamPutOptions,
  StreamResult,
} from './types.js';
export { piecesOf } from './stream-pieces.js';
