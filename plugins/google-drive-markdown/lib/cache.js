// What google-drive-markdown keeps in the engine's item cache
// (SessionContext.openItemCache) between syncs:
//
// - Markdown files, by Drive file ID: the raw bytes Drive gave for a settled
//   download, with the native ID read from them and the accepted Drive
//   metadata (sha256Checksum, md5Checksum, headRevisionId, size). Stored only
//   after the full credential check of the text (markdownLeaks) passed, and
//   only for files Drive lists a sha256Checksum for.
// - With each Markdown file, the record of its credential check (incremental.js):
//   keyed digests of the secrets its bytes passed, never a secret, under a random
//   salt kept in the cache.
// - The folder IDs the last scan reached below its root (the warm listing of
//   tree.js). IDs only, no names.
//
// A file is reused instead of downloaded only when this scan's fresh listing
// shows the same Drive file ID with a sha256Checksum, the engine returns an
// intact entry whose bytes re-hash to exactly that SHA-256, and the stored
// md5Checksum, headRevisionId, size and native ID agree with the listing and
// the bytes. Anything else (no sha256Checksum, no entry, corrupt or
// different) is a download, as without the cache. The cache never replaces a
// listing: a file no longer listed is never read from it.
//
// The engine scopes the cache to the site, the source, the plugin version,
// the settings and the credentials' access principal; RULES below is this
// plugin's part (bump it when what makes bytes acceptable changes).
import { randomBytes } from 'node:crypto';

import { frontMatterId } from 'foliwake/plugin-helpers';

import { secretDigest } from './incremental.js';

/**
 * @typedef {import('foliwake/plugin-api').ItemCache} ItemCache
 * @typedef {import('./tree.js').Entry} Entry
 * @typedef {import('./incremental.js').CheckRecord} CheckRecord
 */

/** The plugin's cache rules version (SessionContext.openItemCache). */
export const RULES = 'gdm-markdown-1';
const FOLDERS_KEY = 'tree.folders';
const FOLDERS_FORMAT = 'gdm-folders/1';
const SALT_KEY = 'checks.salt';
const SALT_BYTES = 32;
const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;

/**
 * The plugin's view of the item cache, or null when the engine offers none (a connection check, an
 * engine without the capability).
 * @param {{ openItemCache?: (version: string) => ItemCache }} ctx the session context
 */
export function markdownCache(ctx) {
  if (typeof ctx.openItemCache !== 'function') return null;
  const cache = ctx.openItemCache(RULES);
  /** @type {Promise<Uint8Array> | null} */
  let salt = null;
  return {
    /**
     * The digest function of check records (incremental.js secretDigest) under this cache's salt:
     * the stored one, or a new random one (stored; records under another salt are not used).
     * @returns {Promise<(secret: string) => string>}
     */
    async digester() {
      salt ??= (async () => {
        const hit = await cache.get(SALT_KEY);
        if (hit !== null && hit.bytes.byteLength === SALT_BYTES) return hit.bytes;
        const fresh = new Uint8Array(randomBytes(SALT_BYTES));
        await cache.put(SALT_KEY, fresh, {});
        return fresh;
      })();
      const key = await salt;
      /** @type {Map<string, string>} */
      const known = new Map();
      return (secret) => {
        let digest = known.get(secret);
        if (digest === undefined) {
          digest = secretDigest(key, secret);
          known.set(secret, digest);
        }
        return digest;
      };
    },

    /**
     * The cached bytes of a listed Markdown file, with the entry's metadata, when they are exactly
     * the listed content, else null.
     * @param {Entry} entry this scan's listing of the file
     * @returns {Promise<{ bytes: Uint8Array, meta: Readonly<Record<string, string | number | null>> } | null>}
     */
    async reuse(entry) {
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
     * with a sha256Checksum, the one a later reuse needs).
     * @param {Entry} entry the accepted listing (after settling)
     * @param {Uint8Array} bytes
     * @param {CheckRecord | null} record
     */
    async store(entry, bytes, record) {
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

    /**
     * The folder IDs the last scan below `rootId` reached, or null.
     * @param {string} rootId
     * @returns {Promise<string[] | null>}
     */
    async folders(rootId) {
      const hit = await cache.get(FOLDERS_KEY);
      if (hit === null || hit.meta.format !== FOLDERS_FORMAT || hit.meta.root !== rootId) return null;
      try {
        const ids = JSON.parse(new TextDecoder().decode(hit.bytes));
        return Array.isArray(ids) && ids.every((id) => typeof id === 'string' && DRIVE_ID.test(id)) ? ids : null;
      } catch {
        return null;
      }
    },

    /**
     * Keeps the folder IDs a complete scan below `rootId` reached.
     * @param {string} rootId
     * @param {readonly string[]} ids
     */
    async saveFolders(rootId, ids) {
      await cache.put(FOLDERS_KEY, new TextEncoder().encode(JSON.stringify(ids)), {
        format: FOLDERS_FORMAT,
        root: rootId,
      });
    },
  };
}
