// What google-drive-markdown keeps in the engine's item cache (SessionContext.openItemCache) between
// syncs: Markdown files by Drive file ID, check records and the folder IDs of the last scan (below).

/*
 * What google-drive-markdown keeps in the engine's item cache
 * (SessionContext.openItemCache) between syncs:
 *
 * - Markdown files, by Drive file ID: the raw bytes Drive gave for a settled
 *   download, with the native ID read from them and the accepted Drive
 *   metadata (sha256Checksum, md5Checksum, headRevisionId, size). Stored only
 *   after the full credential check of the text (markdownLeaks) passed, and
 *   only for files Drive lists a sha256Checksum for.
 * - With each Markdown file, the record of its credential check (incremental.ts):
 *   keyed digests of the secrets its bytes passed, never a secret, under a random
 *   salt kept in the cache.
 * - The folder IDs the last scan reached below its root (the warm listing of
 *   tree.ts). IDs only, no names.
 *
 * A file is reused instead of downloaded only when this scan's fresh listing
 * shows the same Drive file ID with a sha256Checksum, the engine returns an
 * intact entry whose bytes re-hash to exactly that SHA-256, and the stored
 * md5Checksum, headRevisionId, size and native ID agree with the listing and
 * the bytes. Anything else (no sha256Checksum, no entry, corrupt or
 * different) is a download, as without the cache. The cache never replaces a
 * listing: a file no longer listed is never read from it.
 *
 * The engine scopes the cache to the site, the source, the plugin version,
 * the settings and the credentials' access principal; RULES below is this
 * plugin's part (bump it when what makes bytes acceptable changes).
 */
import { randomBytes } from 'node:crypto';

import type { ItemCache } from 'foliwake/plugin-api';
import { frontMatterId } from 'foliwake/plugin-helpers';

import { secretDigest, type CheckRecord } from './incremental.js';
import type { Entry } from './tree.js';

/** The plugin's cache rules version (SessionContext.openItemCache). */
export const RULES = 'gdm-markdown-1';
const FOLDERS_KEY = 'tree.folders';
const FOLDERS_FORMAT = 'gdm-folders/1';
const SALT_KEY = 'checks.salt';
const SALT_BYTES = 32;
const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;

type CacheMeta = Readonly<Record<string, string | number | null>>;

/** The plugin's view of the item cache (markdownCache). */
export type MarkdownCache = ReturnType<typeof markdownCache>;

/** The salt of check records: the stored one, or a new random one (stored). */
async function storedSalt(cache: ItemCache): Promise<Uint8Array> {
  const hit = await cache.get(SALT_KEY);
  if (hit !== null && hit.bytes.byteLength === SALT_BYTES) return hit.bytes;
  const fresh = new Uint8Array(randomBytes(SALT_BYTES));
  await cache.put(SALT_KEY, fresh, {});
  return fresh;
}

/** secretDigest under `key`, computed once per secret. */
function memoizedDigest(key: Uint8Array): (secret: string) => string {
  const known = new Map<string, string>();
  return (secret) => {
    let digest = known.get(secret);
    if (digest === undefined) {
      digest = secretDigest(key, secret);
      known.set(secret, digest);
    }
    return digest;
  };
}

/**
 * The plugin's view of the item cache, or null when the engine offers none (a connection check, an
 * engine without the capability). `ctx`: the session context.
 */
export function markdownCache(ctx: { openItemCache?: (version: string) => ItemCache }) {
  if (typeof ctx.openItemCache !== 'function') return null;
  const cache = ctx.openItemCache(RULES);
  let salt: Promise<Uint8Array> | null = null;
  return {
    /**
     * The digest function of check records (incremental.ts secretDigest) under this cache's salt:
     * the stored one, or a new random one (stored; records under another salt are not used).
     */
    async digester(): Promise<(secret: string) => string> {
      salt ??= storedSalt(cache);
      const key = await salt;
      return memoizedDigest(key);
    },

    /**
     * The cached bytes of a listed Markdown file, with the entry's metadata, when they are exactly
     * the listed content, else null. `entry`: this scan's listing of the file.
     */
    async reuse(entry: Entry): Promise<{ bytes: Uint8Array; meta: CacheMeta } | null> {
      if (entry.sha256 === null || entry.md5 === null || !DRIVE_ID.test(entry.id)) return null;
      const hit = await cache.get(entry.id, entry.sha256);
      if (hit === null) return null;
      const { meta } = hit;
      const same =
        meta.sha256 === entry.sha256 &&
        meta.md5 === entry.md5 &&
        meta.headRevision === entry.headRevision &&
        meta.size === entry.size;
      return same && meta.nativeId === frontMatterId(hit.bytes) ? { bytes: hit.bytes, meta } : null;
    },

    /**
     * Keeps the settled, checked bytes of a listed Markdown file with the record of that check (only
     * with a sha256Checksum, the one a later reuse needs). `entry`: the accepted listing (after settling).
     */
    async store(entry: Entry, bytes: Uint8Array, record: CheckRecord | null) {
      if (entry.sha256 === null || entry.md5 === null || !DRIVE_ID.test(entry.id)) return;
      const meta = {
        nativeId: frontMatterId(bytes),
        sha256: entry.sha256,
        md5: entry.md5,
        headRevision: entry.headRevision,
        size: entry.size,
        ...record,
      };
      await cache.put(entry.id, bytes, meta);
    },

    /** The folder IDs the last scan below `rootId` reached, or null. */
    async folders(rootId: string): Promise<string[] | null> {
      const hit = await cache.get(FOLDERS_KEY);
      if (hit === null || hit.meta.format !== FOLDERS_FORMAT || hit.meta.root !== rootId) return null;
      try {
        const ids = JSON.parse(new TextDecoder().decode(hit.bytes));
        return Array.isArray(ids) && ids.every((id) => typeof id === 'string' && DRIVE_ID.test(id)) ? ids : null;
      } catch {
        return null;
      }
    },

    /** Keeps the folder IDs a complete scan below `rootId` reached. */
    async saveFolders(rootId: string, ids: readonly string[]) {
      await cache.put(FOLDERS_KEY, new TextEncoder().encode(JSON.stringify(ids)), {
        format: FOLDERS_FORMAT,
        root: rootId,
      });
    },
  };
}
