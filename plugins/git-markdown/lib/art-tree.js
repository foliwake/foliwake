// The whole Drive art folder of a git-markdown source, for `foliwake art pull` (engine CLI): a local
// copy of the art for `foliwake dev`, `page check` and desktop Markdown editors, which read
// the images as ordinary files below the pages folder.
//
// Read-only, like a sync: the same settings, credentials (from the caller's credential resolver),
// read-only scope, runtime secrets and checksum checks. It lists every folder below the art folder
// and hands out the image files a sync could read there; it never writes a file (the engine command
// owns the local folder and its manifest). An entry a sync would refuse (a shortcut, a Google file,
// another type, a hidden or unsafe name, two items with one name) is reported as skipped.
import { driveClientFor } from './drive-art.js';
import { createArtKeys } from './art-keys.js';
import { FOLDER_MIME, SETTLE, createDriveImages, downloadSettled, listFolder, listedImage } from './drive-images.js';
import { mediaTypeOf } from './media-types.js';
import { readSettings, settingsProblems } from './settings.js';

/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */
/** @typedef {import('./drive-images.js').DriveImage} DriveImage */
/** @typedef {import('./drive-images.js').SettleTiming} SettleTiming */
/** @typedef {{ path: string, image: DriveImage }} ArtFile */
/** @typedef {{ path: string, reason: string }} Skipped */

const GOOGLE_FILE = 'application/vnd.google-apps.';
const MAX_DEPTH = 32;
const MAX_FILES = 100_000;
const MAX_NAME = 255;
const UNSAFE_NAME = /[\\/\u0000-\u001f\u007f]/;
const FOLDER_FIELDS = 'id,mimeType,trashed,driveId';
const NO_ART_FOLDER = 'the source has no Drive art folder (settings.driveImages)';
const TOO_DEEP = `the art folder is deeper than ${MAX_DEPTH} levels`;
const TOO_MANY = `the art folder has more than ${MAX_FILES} images`;

/**
 * An Error with the fields of a plugin failure (`code`, `retryable`).
 * @param {string} code
 * @param {string} message
 */
const failure = (code, message) => Object.assign(new Error(message), { code, retryable: false });

/**
 * Why a listed name cannot be a path segment of the local copy, or null.
 * @param {unknown} name
 */
function nameProblem(name) {
  if (typeof name !== 'string' || name === '' || name.length > MAX_NAME) return 'not a usable file name';
  if (name === '.' || name === '..' || UNSAFE_NAME.test(name)) return 'not a safe file name';
  if (name.startsWith('.')) return 'a hidden name (starts with ".")';
  return null;
}

/**
 * Why a listed file is not an image a sync could read, or null.
 * @param {Record<string, any>} file
 * @param {string} relative
 */
function fileProblem(file, relative) {
  if (String(file.mimeType).startsWith(GOOGLE_FILE)) return 'a Google file or shortcut, not an uploaded image';
  if (!mediaTypeOf(relative)) return 'not a supported image type';
  const image = listedImage(file);
  if (image.sha256 === null && image.md5 === null) return 'no checksum in Drive';
  return null;
}

/**
 * Lists one folder into `out`; returns the subfolders to list next.
 * @param {Array<Record<string, any>>} children
 * @param {string} base the folder's path below the art folder ('' for the art folder)
 * @param {{ files: ArtFile[], skipped: Skipped[] }} out
 * @returns {Array<{ id: string, path: string }>}
 */
function sortChildren(children, base, out) {
  const counts = new Map();
  for (const child of children) counts.set(child.name, (counts.get(child.name) ?? 0) + 1);
  const folders = [];
  for (const child of children) {
    const relative = base === '' ? String(child.name) : `${base}/${child.name}`;
    const why = nameProblem(child.name) ?? (counts.get(child.name) > 1 ? 'two or more items with this name' : null);
    if (why) {
      out.skipped.push({ path: relative, reason: why });
      continue;
    }
    if (child.mimeType === FOLDER_MIME) {
      folders.push({ id: String(child.id), path: relative });
      continue;
    }
    const problem = fileProblem(child, relative);
    if (problem) out.skipped.push({ path: relative, reason: problem });
    else out.files.push({ path: relative, image: listedImage(child) });
  }
  return folders;
}

/**
 * The scope problem of the first variant whose Drive file lies outside the art folder, or null.
 * @param {ReturnType<typeof createArtKeys>} keys
 * @param {OperationContext} op
 * @param {string} key
 * @param {import('./art-keys.js').ArtVariant[]} variants
 */
async function firstOutside(keys, op, key, variants) {
  for (const v of variants) {
    const outside = await keys.inside(op, key, v);
    if (outside) return outside;
  }
  return null;
}

/**
 * The art folder reader of one source's settings and credentials.
 * @param {{ settings: Readonly<Record<string, unknown>>, credentials: Readonly<Record<string, string>>,
 *   registerSecret: (value: string) => void, settle?: SettleTiming }} options
 */
export async function openArtTree({ settings, credentials, registerSecret, settle = SETTLE }) {
  const problems = settingsProblems(settings);
  if (problems.length > 0) {
    const fields = problems.map((p) => p.field).join(', ');
    throw failure('SOURCE_CONFIG_INVALID', `git-markdown: invalid settings (${fields})`);
  }
  const config = readSettings(settings).driveImages;
  if (config === null) throw failure('SOURCE_CONFIG_INVALID', NO_ART_FOLDER);
  const ctx = { sourceId: 'art-pull', credentials, registerSecret, logger: { info() {}, warn() {} } };
  const drive = await driveClientFor(config, /** @type {any} */ (ctx));

  return {
    prefix: config.prefix,
    folderId: config.folderId,
    manifest: config.manifest,

    /**
     * Every image file below the art folder, and what was skipped. Throws the Drive failure.
     * @param {OperationContext} op
     */
    async list(op) {
      const root = await drive.openFolder(op, config.folderId, FOLDER_FIELDS, 'driveImages.folderId');
      /** @type {{ files: ArtFile[], skipped: Skipped[] }} */
      const out = { files: [], skipped: [] };
      let level = [{ id: root.id, path: '' }];
      for (let depth = 0; level.length > 0; depth += 1) {
        if (depth > MAX_DEPTH) throw failure('SOURCE_LIMIT_EXCEEDED', TOO_DEEP);
        const next = [];
        for (const folder of level) {
          const children = await listFolder(drive, op, { id: folder.id, driveId: root.driveId });
          next.push(...sortChildren(children, folder.path, out));
        }
        if (out.files.length > MAX_FILES) throw failure('SOURCE_LIMIT_EXCEEDED', TOO_MANY);
        level = next;
      }
      return out;
    },

    /**
     * Every variant file of every art key in the manifests (the shared library in the Drive folder and the
     * repository's own manifest `own`, read by the caller from the working copy), as paths relative to `_art/`:
     * `<variant>/<key>.<ext>`. `countries`: only `default` and these variants (null: all). A key that cannot
     * be resolved is skipped with its reason. Throws when the manifests cannot be read.
     * @param {OperationContext} op
     * @param {Uint8Array | null} own
     * @param {readonly string[] | null} countries
     */
    async listKeys(op, own, countries) {
      const root = await drive.openFolder(op, config.folderId, FOLDER_FIELDS, 'driveImages.folderId');
      const images = createDriveImages({
        drive,
        folderId: root.id,
        prefix: config.prefix,
        driveId: root.driveId,
        settle,
      });
      const ownManifest = async () => ({ bytes: own });
      const keys = createArtKeys({
        drive,
        settle,
        art: images,
        library: config.library,
        ownManifest,
        manifestName: config.manifest,
      });
      const all = await keys.keys(op);
      if (!all.ok) throw failure(all.problem.code, all.problem.message);
      /** @type {{ files: ArtFile[], skipped: Skipped[], incomplete?: boolean }} */
      const out = { files: [], skipped: [] };
      const wanted = (/** @type {string} */ variant) =>
        countries === null || variant === 'default' || countries.includes(variant);
      for (const key of all.keys) {
        const resolved = await keys.resolve(op, key);
        const variants = resolved.ok ? resolved.variants.filter((x) => wanted(x.variant)) : [];
        const refused = resolved.ok ? await firstOutside(keys, op, key, variants) : resolved;
        if (refused) {
          out.skipped.push({ path: `art:${key}`, reason: refused.problem.message });
          // The key's earlier files cannot be told apart from removed ones: nothing is removed this time.
          out.incomplete = true;
        } else for (const v of variants) out.files.push({ path: `${v.variant}/${key}${v.extension}`, image: v.image });
      }
      return out;
    },

    /**
     * The listed bytes of one file (checksum-verified, retried while it is being saved), or a Problem.
     * @param {OperationContext} op
     * @param {ArtFile} file
     * @param {number} maxBytes
     */
    read(op, file, maxBytes) {
      const what = `${config.prefix}/${file.path}`;
      return downloadSettled({ drive, settle }, op, file.image, what, maxBytes);
    },
  };
}
