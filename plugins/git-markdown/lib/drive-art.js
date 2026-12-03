// The session side of a git-markdown Drive art folder (`settings.driveImages`): the Google client,
// the folder check of checkConnection and beginScan, the recorded image versions of a page and the
// warning about files committed below the art prefix. The per-scan resolution and downloads are in
// drive-images.js, the fingerprints in fingerprints.js.
//
// The Google code (token provider with the read-only scope check, approved fetch, runtime secrets,
// Drive client) is the google-docs connector's, loaded only when the setting is used, so a plain
// git-markdown source has no Google dependency at run time. Credentials come only from
// ctx.credentials (the engine's credential resolver); every part of a service-account JSON key is
// registered as a runtime secret before any request, so the engine redacts it everywhere.
import { createHash } from 'node:crypto';

import { createArtKeys, parseArtHandle } from './art-keys.js';
import { createDriveImages, isCodedFailure } from './drive-images.js';

/** @typedef {import('foliwake/plugin-api').SessionContext} SessionContext */
/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */
/** @typedef {import('foliwake/plugin-api').ObservedValues} ObservedValues */
/** @typedef {import('./settings.js').DriveImagesSettings} DriveImagesSettings */
/** @typedef {import('./drive-images.js').SettleTiming} SettleTiming */
/** @typedef {ReturnType<typeof createDriveImages>} DriveImages */
/** @typedef {ReturnType<typeof createArtKeys>} ArtKeys */

const FOLDER_FIELDS = 'id,mimeType,trashed,driveId';
const FOLDER_SETTING = 'settings.driveImages.folderId';

/** Observed keys of one page: `drive_art_1` … (JSON lists of [path, fileId, sha256, md5, size, revision]). */
const OBSERVED_PREFIX = 'drive_art_';
const MAX_OBSERVED_KEYS = 30;
const MAX_OBSERVED_VALUE = 8000;
/** How many committed paths below the prefix a warning names. */
const SHOWN_COMMITTED = 3;

/**
 * The Google client of `driveImages`, with the credential parts registered as runtime secrets.
 * @param {DriveImagesSettings} config
 * @param {SessionContext} ctx
 */
export async function driveClientFor(config, ctx) {
  const [auth, { createDriveClient }, secretsModule] = await Promise.all([
    import('@foliwake/google-docs/auth'),
    import('@foliwake/google-docs/drive'),
    import('@foliwake/google-docs/secrets'),
  ]);
  const secrets = secretsModule.createSecretRegistry(ctx);
  // The engine knows each credential value as a whole; the parts of a JSON key (private key, its ID,
  // PEM body lines, escaped forms) are registered here, before any request or log line. Without
  // registerSecret every Drive request fails with SOURCE_UNSUPPORTED before a token is used.
  if (typeof ctx.registerSecret === 'function') {
    for (const value of secretsModule.constituentSecrets(ctx.credentials)) secrets.add(value);
  }
  const tokens = auth.createTokenProvider(config.auth, ctx.credentials, secrets, [auth.SCOPE_DRIVE_READONLY]);
  return createDriveClient(tokens);
}

/**
 * The Drive art folder of a session.
 * @param {DriveImagesSettings} config
 * @param {Awaited<ReturnType<typeof driveClientFor>>} drive
 * @param {SettleTiming} settle
 */
export function createDriveArt(config, drive, settle) {
  /**
   * The configured folder: it must exist, be shared, be a folder and not be trashed.
   * Throws the client's coded failure.
   * @param {OperationContext} op
   */
  const openFolder = (op) => drive.openFolder(op, config.folderId, FOLDER_FIELDS, FOLDER_SETTING);

  return {
    prefix: config.prefix,
    folderId: config.folderId,
    manifest: config.manifest,

    /**
     * The art keys of a scan (art-keys.js), over its art folder and the source's own manifest.
     * @param {DriveImages} images
     * @param {Parameters<typeof createArtKeys>[0]['ownManifest']} ownManifest
     */
    keysOf(images, ownManifest) {
      const { library, manifest } = config;
      return createArtKeys({ drive, settle, art: images, library, ownManifest, manifestName: manifest });
    },

    /**
     * The art folder of a new scan; a folder that cannot be used fails the scan with the Drive code.
     * @param {OperationContext} op
     * @returns {Promise<DriveImages>}
     */
    async beginScan(op) {
      const folder = await openFolder(op);
      const { prefix } = config;
      return createDriveImages({ drive, folderId: folder.id, prefix, driveId: folder.driveId, settle });
    },

    /**
     * Why the folder cannot be used, or null (checkConnection).
     * @param {OperationContext} op
     * @returns {Promise<{ code: string, message: string, fix: string | null, retryable: boolean } | null>}
     */
    async check(op) {
      try {
        await openFolder(op);
        return null;
      } catch (error) {
        if (!isCodedFailure(error)) throw error;
        const fix = typeof error.fix === 'string' ? error.fix : null;
        return { code: error.code, message: `Drive art folder: ${error.message}`, fix, retryable: error.retryable };
      }
    },
  };
}

/**
 * The Drive image versions a page was built from, as PageResult `observed`: `drive_art_<n>` values,
 * each a JSON list of [path, fileId, sha256, md5, size, headRevisionId]. The engine stores them with
 * the snapshot item, so the snapshot names the exact Drive files a preview showed and a publication
 * of that snapshot delivers. Undefined when the page has no Drive image.
 * @param {DriveImages} art
 * @param {OperationContext} op
 * @param {readonly string[]} handles the page's media handles
 * @param {ArtKeys | null} [keys] the art keys of the scan: their variants and the library file are recorded too
 * @returns {Promise<ObservedValues | undefined>}
 */
export async function observedOf(art, op, handles, keys = null) {
  const rows = [];
  for (const handle of handles.filter((h) => art.owns(h))) {
    const found = await art.resolve(op, handle);
    if (!found.ok) continue;
    rows.push(rowOf(handle, found.image));
  }
  rows.push(...(keys ? await keyRows(keys, op, handles) : []));
  if (rows.length === 0) return undefined;
  const chunks = chunked(rows);
  if (chunks.length <= MAX_OBSERVED_KEYS) {
    return Object.fromEntries(chunks.map((chunk, i) => [`${OBSERVED_PREFIX}${i + 1}`, JSON.stringify(chunk)]));
  }
  // Too many images to list: their digest still pins them (an unrealistic page, kept bounded).
  const all = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  return { [`${OBSERVED_PREFIX}digest`]: `sha256:${all}`, [`${OBSERVED_PREFIX}count`]: String(rows.length) };
}

/**
 * One observed row: [handle, fileId, sha256, md5, size, headRevisionId].
 * @param {string} handle @param {import('./drive-images.js').DriveImage} image
 */
function rowOf(handle, image) {
  const { id, sha256, md5, size, headRevision } = image;
  return [handle, id, sha256, md5, size, headRevision];
}

/**
 * The rows of the art key variants among `handles` (`art:<variant>:<key>`), and of the library file they came from.
 * @param {ArtKeys} keys @param {OperationContext} op @param {readonly string[]} handles
 */
async function keyRows(keys, op, handles) {
  const rows = [];
  for (const handle of handles) {
    const parsed = parseArtHandle(handle);
    const resolved = parsed ? await keys.resolve(op, parsed.key) : null;
    const variant = resolved?.ok ? resolved.variants.find((v) => v.variant === parsed?.variant) : undefined;
    if (variant) rows.push(rowOf(handle, variant.image));
  }
  const library = rows.length > 0 ? await keys.library(op) : null;
  if (library) rows.push(rowOf('library', library));
  return rows;
}

/**
 * Rows packed into lists whose JSON stays within MAX_OBSERVED_VALUE characters.
 * @param {Array<Array<string | number | null>>} rows
 */
function chunked(rows) {
  /** @type {Array<typeof rows>} */
  const out = [];
  /** @type {typeof rows} */
  let current = [];
  for (const row of rows) {
    const fits = JSON.stringify([...current, row]).length <= MAX_OBSERVED_VALUE;
    if (!fits && current.length > 0) {
      out.push(current);
      current = [];
    }
    current.push(row);
  }
  if (current.length > 0) out.push(current);
  return out;
}

/**
 * The warning about files committed below the art prefix (they are never read), or null.
 * @param {string} prefix
 * @param {readonly string[]} committed folder-relative paths of blobs below the prefix
 * @param {(relative: string) => string} shown the repository-relative form
 */
export function committedArtWarning(prefix, committed, shown) {
  if (committed.length === 0) return null;
  const names = committed.slice(0, SHOWN_COMMITTED).map(shown).join(', ');
  const more = committed.length > SHOWN_COMMITTED ? ` and ${committed.length - SHOWN_COMMITTED} more` : '';
  return (
    `${committed.length} file(s) committed below ${prefix}/ are ignored (${names}${more}): ` +
    'images there are read from the Drive art folder; remove them from Git or add the folder to .gitignore'
  );
}

/**
 * The page warning for a Drive image whose path is also committed in Git (the Git file is ignored).
 * @param {string} file the repository-relative path
 */
export const shadowedMessage = (file) =>
  `${file} is committed in Git but read from the Drive art folder; the Git file is ignored`;
