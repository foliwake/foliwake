// Moved to the @foliwake/versioned-repository workspace package (R3 P2, packages/versioned-repository/src/store/s3.ts).
// A pure re-export: one module instance per process (StoreError identity, capability cache).
export { PROBE_PREFIX, createS3Store, deleteProbeObject, ensureBucket, type S3Store, type S3StoreOptions } from '@foliwake/versioned-repository/store/s3';
