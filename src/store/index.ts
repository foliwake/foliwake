// Store entry point.
export { createS3Store } from './s3.js';
// The site's store from its configuration (S3, or a local folder for file:/// endpoints); ensureBucket covers both.
export { checkStoreCapabilities, cleanupProbeObjects, closeLocalStores, deleteProbeObject, ensureBucket, ensureStoreCapabilities, isLocalStore, openStore, openStoreToRead, removeLocalBucket } from './open.js';
export { probeKeys } from './capabilities.js';
export { clearCapabilityCache, invalidateStoreCapabilities } from './capability-cache.js';
export { createMemoryStore } from './memory.js';
export { putImmutable } from './immutable.js';
export { StoreError, type StoreErrorKind } from './errors.js';
export type { GetResult, PutCreateOnlyResult, PutIfMatchResult, Store, StoreToken } from './types.js';
