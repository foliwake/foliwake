// Moved to the @foliwake/versioned-repository workspace package (R3 P1, packages/versioned-repository/src/store/capability-cache.ts).
// A pure re-export: one module instance per process (StoreError identity, capability cache).
export { DEFAULT_CAPABILITY_TTL_MS, MAX_CAPABILITY_TTL_MS, MAX_ENTRIES, capabilityCacheStats, capabilityTtlMs, clearCapabilityCache, configIdentity, ensureStoreCapabilities, fetchIdentity, invalidateStoreCapabilities, setStoreIdentity, storeIdentity, type EnsureOptions, type EnsuredCapabilities, type StoreConfigFields } from '@foliwake/versioned-repository/store';
