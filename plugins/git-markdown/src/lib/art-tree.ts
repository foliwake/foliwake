// The whole Drive art folder of a git-markdown source, for `foliwake art pull` (engine CLI): a local copy of
// the art for `foliwake dev`, `page check` and desktop Markdown editors. Read-only, like a sync: the same
// settings, credentials, read-only scope, runtime secrets and checksum checks. It hands out the image files a
// sync could read and never writes a file; an entry a sync would refuse is reported as skipped.
import type { OperationContext, SessionContext } from 'foliwake/plugin-api';

import { type ArtKeys, type ArtVariant, createArtKeys } from './art-keys.js';
import { sortChildren, type ArtFile, type ArtListing } from './art-tree-listing.js';
import { driveClientFor, type GoogleDrive } from './drive-client.js';
import { SETTLE, downloadSettled, listFolder } from './drive-download.js';
import type { Read, Refused, SettleTiming } from './drive-files.js';
import { createDriveImages } from './drive-images.js';
import type { DriveImagesSettings } from './drive-images-settings.js';
import { readSettings, settingsProblems } from './settings.js';

export type { ArtFile, ArtListing, Skipped } from './art-tree-listing.js';

export type ArtTreeOptions = {
  settings: Readonly<Record<string, unknown>>;
  credentials: Readonly<Record<string, string>>;
  registerSecret: (value: string) => void;
  settle?: SettleTiming;
};

const MAX_DEPTH = 32;
const MAX_FILES = 100_000;
const FOLDER_FIELDS = 'id,mimeType,trashed,driveId';
const NO_ART_FOLDER = 'the source has no Drive art folder (settings.driveImages)';
const TOO_DEEP = `the art folder is deeper than ${MAX_DEPTH} levels`;
const TOO_MANY = `the art folder has more than ${MAX_FILES} images`;

/** An Error with the fields of a plugin failure (`code`, `retryable`). */
const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code, retryable: false });

/** The `driveImages` settings of a source, or the failure that refuses them. */
function artFolderSettings(settings: Readonly<Record<string, unknown>>): DriveImagesSettings {
  const problems = settingsProblems(settings);
  if (problems.length > 0) {
    const fields = problems.map((p) => p.field).join(', ');
    throw failure('SOURCE_CONFIG_INVALID', `git-markdown: invalid settings (${fields})`);
  }
  const config = readSettings(settings).driveImages;
  if (config === null) throw failure('SOURCE_CONFIG_INVALID', NO_ART_FOLDER);
  return config;
}

/** Every image file below the art folder, and what was skipped. Throws the Drive failure. */
async function listArtFolder(drive: GoogleDrive, config: DriveImagesSettings, op: OperationContext) {
  const root = await drive.openFolder(op, config.folderId, FOLDER_FIELDS, 'driveImages.folderId');
  const out: ArtListing = { files: [], skipped: [] };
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
}

/** The art keys of the manifests: the shared library in the Drive folder and the repository's own `own`. */
async function artKeysOf(
  drive: GoogleDrive,
  config: DriveImagesSettings,
  settle: SettleTiming,
  op: OperationContext,
  own: Uint8Array | null,
) {
  const root = await drive.openFolder(op, config.folderId, FOLDER_FIELDS, 'driveImages.folderId');
  const images = createDriveImages({ drive, folderId: root.id, prefix: config.prefix, driveId: root.driveId, settle });
  const ownManifest = async () => ({ bytes: own });
  return createArtKeys({
    drive,
    settle,
    art: images,
    library: config.library,
    ownManifest,
    manifestName: config.manifest,
  });
}

/** The scope problem of the first variant whose Drive file lies outside the art folder, or null. */
async function firstOutside(
  keys: ArtKeys,
  op: OperationContext,
  key: string,
  variants: ArtVariant[],
): Promise<Refused | null> {
  for (const v of variants) {
    const outside = await keys.inside(op, key, v);
    if (outside) return outside;
  }
  return null;
}

/**
 * Every variant file of every art key in the manifests, as paths relative to `_art/`: `<variant>/<key>.<ext>`.
 * `countries`: only `default` and these variants (null: all). A key that cannot be resolved is skipped with
 * its reason. Throws when the manifests cannot be read.
 */
async function listArtKeys(
  keys: ArtKeys,
  op: OperationContext,
  countries: readonly string[] | null,
): Promise<ArtListing> {
  const all = await keys.keys(op);
  if (!all.ok) throw failure(all.problem.code, all.problem.message);
  const out: ArtListing = { files: [], skipped: [] };
  const wanted = (variant: string) => countries === null || variant === 'default' || countries.includes(variant);
  for (const key of all.keys) {
    const resolved = await keys.resolve(op, key);
    const variants = resolved.ok ? resolved.variants.filter((x) => wanted(x.variant)) : [];
    const refused = resolved.ok ? await firstOutside(keys, op, key, variants) : resolved;
    if (refused) {
      out.skipped.push({ path: `art:${key}`, reason: refused.problem.message });
      // The key's earlier files cannot be told apart from removed ones: nothing is removed this time.
      out.incomplete = true;
    } else {
      for (const v of variants) {
        out.files.push({ path: `${v.variant}/${key}${v.extension}`, image: v.image });
      }
    }
  }
  return out;
}

/** The art folder reader of one source's settings and credentials. */
export async function openArtTree({ settings, credentials, registerSecret, settle = SETTLE }: ArtTreeOptions) {
  const config = artFolderSettings(settings);
  const ctx = { sourceId: 'art-pull', credentials, registerSecret, logger: { info() {}, warn() {} } };
  const drive = await driveClientFor(config, ctx as SessionContext);

  return {
    prefix: config.prefix,
    folderId: config.folderId,
    manifest: config.manifest,

    /** Every image file below the art folder, and what was skipped. Throws the Drive failure. */
    list: (op: OperationContext) => listArtFolder(drive, config, op),

    /** Every variant file of every art key in the manifests (see listArtKeys); `own`: the working copy's. */
    async listKeys(op: OperationContext, own: Uint8Array | null, countries: readonly string[] | null) {
      const keys = await artKeysOf(drive, config, settle, op, own);
      return listArtKeys(keys, op, countries);
    },

    /** The listed bytes of one file (checksum-verified, retried while it is being saved), or a Problem. */
    read(op: OperationContext, file: ArtFile, maxBytes: number): Promise<Read> {
      const what = `${config.prefix}/${file.path}`;
      return downloadSettled({ drive, settle }, op, file.image, what, maxBytes);
    },
  };
}
