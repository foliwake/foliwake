// The engine-owned acquisition cache a session may open (SessionContext.openItemCache): upstream
// bytes a plugin has checked, kept across syncs by key. A missing or broken entry is never an
// error: the plugin downloads instead.

/** SessionContext.openItemCache: upstream bytes a plugin checked, by key (e.g. a provider's file ID). */
export interface ItemCache {
  /**
   * The entry stored under `key` (`^[A-Za-z0-9_.:-]{1,200}$`, else a TypeError), or null when it
   * is absent, unreadable or corrupt (its bytes do not re-hash to the SHA-256 recorded at put();
   * such an entry is removed). With `sha256` (64 lower-case hex), also null unless that is the
   * recorded SHA-256. Never throws for a missing or broken entry: the plugin downloads instead.
   */
  get(key: string, sha256?: string): Promise<CachedItem | null>;
  /**
   * Stores `bytes` and `meta` under `key`, atomically, replacing an earlier entry; the engine
   * records the SHA-256 of `bytes` and evicts the least recently used entries beyond its bounds.
   * False, nothing stored: bytes over 8 MiB, `meta` over 32 fields or 4 KiB as JSON, bytes or meta
   * that contain a secret of this session, or a storage failure (never thrown). Store only bytes
   * the plugin has verified and checked as it checks content it returns.
   */
  put(key: string, bytes: Uint8Array, meta: Readonly<Record<string, string | number | null>>): Promise<boolean>;
}

/** An entry of an ItemCache: the stored bytes, their SHA-256 (re-hashed on this read) and the plugin's metadata. */
export interface CachedItem {
  bytes: Uint8Array;
  sha256: string;
  meta: Readonly<Record<string, string | number | null>>;
}
