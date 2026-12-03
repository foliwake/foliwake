// Art keys of one scan (git-markdown with `driveImages`): `art:<key>` → the Drive files of its variants,
// through the art manifests (art-manifest.js). The engine finds a key's picture in `_art/<variant>/<key>.<ext>`
// of the snapshot (src/content/art-keys.ts), so readPage offers every variant of every key a page uses as media
// at that path, and the engine picks the page's country, else `default`.
//
// Resolution is by Drive file ID: moving or renaming a picture in Drive, or a lesson folder in Git, changes
// nothing. The manifests are read once per scan, and only when a page uses a key. A pinned entry (`sha256` and
// `type`) needs no Drive request until its bytes are read, and the bytes must have that checksum. Before any
// bytes are read, the file must lie inside the Drive art folder (art-scope.js): a manifest cannot reach other
// files the source's credentials happen to read.
import { ART_FOLDER, artFileOf } from 'foliwake/plugin-helpers';

import { mergeArtTables, parseArtManifest } from './art-manifest.js';
import { createArtScope, parentsOf } from './art-scope.js';
import { downloadSettled, isCodedFailure, listedImage, problem } from './drive-images.js';
import { mediaTypeOf } from './media-types.js';

/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */
/** @typedef {import('./drive-images.js').DriveImage} DriveImage */
/** @typedef {import('./drive-images.js').Problem} Problem */
/** @typedef {import('./drive-images.js').Read} Read */
/** @typedef {import('./art-manifest.js').ArtEntry} ArtEntry */
/** @typedef {import('./art-manifest.js').ArtTable} ArtTable */
/**
 * One variant of a key; `pinned`: its checksum comes from the manifest, not from Drive; `parents`: the Drive file's
 * parent folders when its metadata was read (null for a pinned entry that needed no request).
 * @typedef {{ variant: string, image: DriveImage, extension: string, file: string, pinned: boolean,
 *   parents: string[] | null }} ArtVariant
 */
/**
 * The Drive client part art keys use: the folder walk and downloads, and one file's metadata.
 * @typedef {import('./drive-images.js').DriveClient & { getFile: (op: OperationContext, id: string,
 *   fields: string, what?: string) => Promise<Record<string, any> | null> }} ArtDrive
 */
/** @typedef {{ ok: true, variants: ArtVariant[] } | { ok: false, problem: Problem }} KeyResolution */
/**
 * @typedef {{ ok: true, table: ArtTable, library: DriveImage | null } | { ok: false, problem: Problem }} Tables
 * @typedef {{ ok: true, image: DriveImage, extension: string, parents: string[] | null }} EntryImage
 */

const FILE_FIELDS = 'id,name,mimeType,md5Checksum,sha256Checksum,size,headRevisionId,trashed,parents';
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MANIFEST_FIX = 'Correct the art manifest (format "foliwake-art/1", see the git-markdown README).';
const STALE_PIN = "the Drive file's bytes are not the ones the art manifest pins";
const STALE_PIN_FIX = 'Update the checksum in the art manifest, or remove it to follow Drive.';
const KEY_FIX = 'Add the key to the art manifest (art-library.json in the Drive art folder, or the repository one).';

/** The handle of one variant of a key (opaque to the engine). @param {string} variant @param {string} key */
export const artHandle = (variant, key) => `art:${variant}:${key}`;

/** The variant and key of an art handle, or null. @param {string} handle */
export function parseArtHandle(handle) {
  const match = handle.match(/^art:([a-z]{2,3}|default):(.+)$/);
  return match ? { variant: String(match[1]), key: String(match[2]) } : null;
}

/** Whether a folder-relative path is in the reserved folder of art keys. @param {string} relative */
export const isArtFolderPath = (relative) => relative === ART_FOLDER || relative.startsWith(`${ART_FOLDER}/`);

/**
 * @param {string} label @param {string} message
 * @returns {{ ok: false, problem: Problem }}
 */
const manifestProblem = (label, message) =>
  problem('SOURCE_CONFIG_INVALID', `the art manifest ${label} cannot be used: ${message}`, MANIFEST_FIX);

/**
 * The Drive image of an entry: from the entry itself when it is pinned (sha256 and type), else from Drive.
 * @param {ArtDrive} drive
 * @param {OperationContext} op
 * @param {ArtEntry} entry
 * @param {string} shown names the key and variant in messages
 * @returns {Promise<EntryImage | { ok: false, problem: Problem }>}
 */
async function imageOfEntry(drive, op, entry, shown) {
  if (entry.sha256 !== null && entry.type !== null) {
    const image = { id: entry.drive, sha256: entry.sha256, md5: entry.md5, size: entry.size, headRevision: null };
    return { ok: true, image, extension: `.${entry.type}`, parents: null };
  }
  const file = await drive.getFile(op, entry.drive, FILE_FIELDS, shown);
  if (file === null || file.trashed === true) {
    const message = `${shown}: Drive file ${entry.drive} is not found, trashed or not shared with this source`;
    return problem(
      'CONTENT_IMAGE_NOT_FOUND',
      message,
      'Share the file, or correct its "drive" ID in the art manifest.',
    );
  }
  const image = listedImage(file);
  if (image.sha256 === null && image.md5 === null) {
    return problem('SOURCE_UNSUPPORTED', `${shown}: the Drive file has no checksum (a Google file?)`, null);
  }
  const stale =
    (entry.sha256 !== null && entry.sha256 !== image.sha256) || (entry.md5 !== null && entry.md5 !== image.md5);
  if (stale) {
    const message = `${shown}: the Drive file's checksum is not the one the art manifest pins`;
    return problem(
      'CONTENT_ART_MISMATCH',
      message,
      'Update the checksum in the art manifest, or remove it to follow Drive.',
    );
  }
  const extension = entry.type !== null ? `.${entry.type}` : extensionOf(String(file.name));
  if (extension === null)
    return problem('CONTENT_IMAGE_TYPE', `${shown}: the Drive file is not a supported image type`, null);
  return { ok: true, image, extension, parents: parentsOf(file) };
}

/** @param {string} name */
function extensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot >= 0 && mediaTypeOf(name) ? name.slice(dot).toLowerCase() : null;
}

/**
 * The art keys of one scan.
 * @param {{ drive: ArtDrive,
 *   settle: import('./drive-images.js').SettleTiming,
 *   art: ReturnType<typeof import('./drive-images.js').createDriveImages>, library: string,
 *   ownManifest: (op: OperationContext) => Promise<{ bytes: Uint8Array | null } | { ok: false, problem: Problem }>,
 *   manifestName: string }} options
 */
export function createArtKeys({ drive, settle, art, library, ownManifest, manifestName }) {
  /** @type {Promise<Tables> | null} */
  let tables = null;
  /** @type {Map<string, Promise<KeyResolution>>} */
  const keys = new Map();
  const scope = createArtScope({ drive, knownFolder: art.knownFolder });
  /** @type {Map<string, Promise<{ ok: false, problem: Problem } | null>>} `<variant>:<key>` → scope check */
  const located = new Map();

  /**
   * The shared library from the art folder (empty when there is none).
   * @param {OperationContext} op
   * @returns {Promise<{ ok: true, table: ArtTable, image: DriveImage | null } | { ok: false, problem: Problem }>}
   */
  async function readLibrary(op) {
    const found = await art.resolve(op, `${art.prefix}/${library}`);
    if (!found.ok && found.problem.code === 'CONTENT_IMAGE_NOT_FOUND')
      return { ok: true, table: new Map(), image: null };
    if (!found.ok) return found;
    const read = await downloadSettled({ drive, settle }, op, found.image, library, MAX_MANIFEST_BYTES);
    if (!read.ok) return read;
    const parsed = parseArtManifest(new TextDecoder('utf-8').decode(read.bytes));
    if (!parsed.ok) return manifestProblem(`${library} (Drive art folder)`, parsed.message);
    return { ok: true, table: parsed.table, image: found.image };
  }

  /** @param {OperationContext} op @returns {Promise<Tables>} */
  async function readTables(op) {
    const shared = await readLibrary(op);
    if (!shared.ok) return shared;
    const own = await ownManifest(op);
    if ('problem' in own) return own;
    if (own.bytes === null) return { ok: true, table: shared.table, library: shared.image };
    const parsed = parseArtManifest(new TextDecoder('utf-8').decode(own.bytes));
    if (!parsed.ok) return manifestProblem(manifestName, parsed.message);
    return { ok: true, table: mergeArtTables(shared.table, parsed.table), library: shared.image };
  }

  /** @param {OperationContext} op */
  function tablesOf(op) {
    if (!tables) tables = readTables(op).catch((error) => failure(error, 'art manifests'));
    return tables;
  }

  /** @param {OperationContext} op @param {string} key @returns {Promise<KeyResolution>} */
  async function resolveKey(op, key) {
    const loaded = await tablesOf(op);
    if (!loaded.ok) return loaded;
    const variants = loaded.table.get(key);
    if (!variants || variants.size === 0)
      return problem('CONTENT_IMAGE_NOT_FOUND', `art:${key} is not in the art manifests`, KEY_FIX);
    /** @type {ArtVariant[]} */
    const out = [];
    for (const [variant, entry] of [...variants].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const found = await imageOfEntry(drive, op, entry, `art:${key} (${variant})`).catch((error) =>
        failure(error, key),
      );
      if (!found.ok) return found;
      out.push({
        variant,
        image: found.image,
        extension: found.extension,
        file: artFileOf(variant, key, found.extension),
        pinned: entry.sha256 !== null || entry.md5 !== null,
        parents: found.parents,
      });
    }
    return { ok: true, variants: out };
  }

  return {
    /**
     * Every key of the manifests (sorted), or why they cannot be read (`foliwake art pull`).
     * @param {OperationContext} op
     * @returns {Promise<{ ok: true, keys: string[] } | { ok: false, problem: Problem }>}
     */
    async keys(op) {
      const loaded = await tablesOf(op);
      return loaded.ok ? { ok: true, keys: [...loaded.table.keys()].sort() } : loaded;
    },

    /**
     * Every variant of `key` (sorted), or why the key cannot be used. Cached per scan.
     * @param {OperationContext} op @param {string} key
     */
    resolve(op, key) {
      let pending = keys.get(key);
      if (!pending) {
        pending = resolveKey(op, key);
        keys.set(key, pending);
      }
      return pending;
    },

    /**
     * Null when the Drive file of a variant lies inside the art folder, else why it cannot be read. Cached per scan.
     * @param {OperationContext} op @param {string} key @param {ArtVariant} found
     * @returns {Promise<{ ok: false, problem: Problem } | null>}
     */
    inside(op, key, found) {
      const at = `${found.variant}:${key}`;
      let pending = located.get(at);
      if (!pending) {
        const shown = `art:${key} (${found.variant})`;
        pending = scope.check(op, found.image.id, found.parents, shown).catch((error) => failure(error, shown));
        located.set(at, pending);
      }
      return pending;
    },

    /** The library file this scan read (null: none), once the manifests are loaded. @param {OperationContext} op */
    async library(op) {
      const loaded = await tablesOf(op);
      return loaded.ok ? loaded.library : null;
    },

    /**
     * The bytes of one variant, exactly the ones its manifest entry or Drive listing describes.
     * @param {OperationContext} op @param {string} variant @param {string} key @param {number} maxBytes
     * @returns {Promise<Read>}
     */
    async read(op, variant, key, maxBytes) {
      const resolved = await this.resolve(op, key);
      if (!resolved.ok) return resolved;
      const found = resolved.variants.find((v) => v.variant === variant);
      if (!found) return problem('SOURCE_INVALID_OUTPUT', `art:${key} has no variant ${variant}`);
      const outside = await this.inside(op, key, found);
      if (outside) return outside;
      const shown = `art:${key} (${variant})`;
      const read = await downloadSettled({ drive, settle }, op, found.image, shown, maxBytes);
      // Bytes that never match a checksum the manifest pins: the manifest is stale, waiting does not help.
      const stale = !read.ok && found.pinned && read.problem.code === 'SOURCE_CHANGED';
      return stale ? problem('CONTENT_ART_MISMATCH', `${shown}: ${STALE_PIN}`, STALE_PIN_FIX) : read;
    },
  };
}

/**
 * A coded Google failure as a Problem; anything else is thrown on.
 * @param {unknown} error @param {string} what
 * @returns {{ ok: false, problem: Problem }}
 */
function failure(error, what) {
  if (!isCodedFailure(error)) throw error;
  const out = problem(
    error.code,
    `${what}: ${error.message}`,
    typeof error.fix === 'string' ? error.fix : null,
    error.retryable,
  );
  out.problem.retryAfterMs = typeof error.retryAfterMs === 'number' ? error.retryAfterMs : null;
  return out;
}
