// The session side of a git-markdown Drive art folder (`settings.driveImages`): the folder check of
// checkConnection and beginScan, the art keys of a scan, and the warning about files committed below the
// art prefix. The Google client is in drive-client.ts, the per-scan resolution and downloads in
// drive-images.ts, the recorded image versions of a page in observed.ts, the fingerprints in fingerprints.ts.
import type { OperationContext } from 'foliwake/plugin-api';

import { type ArtKeysOptions, createArtKeys } from './art-keys.js';
import type { GoogleDrive } from './drive-client.js';
import { isCodedFailure, type SettleTiming } from './drive-files.js';
import { createDriveImages, type DriveImages } from './drive-images.js';
import type { DriveImagesSettings } from './drive-images-settings.js';

export { observedOf } from './observed.js';

/** The Drive art folder of a session (createDriveArt). */
export type DriveArt = ReturnType<typeof createDriveArt>;

/** Why the art folder cannot be used, as checkConnection reports it. */
export type FolderProblem = { code: string; message: string; fix: string | null; retryable: boolean };

const FOLDER_FIELDS = 'id,mimeType,trashed,driveId';
const FOLDER_SETTING = 'settings.driveImages.folderId';
/** How many committed paths below the prefix a warning names. */
const SHOWN_COMMITTED = 3;

/** The Drive art folder of a session. */
export function createDriveArt(config: DriveImagesSettings, drive: GoogleDrive, settle: SettleTiming) {
  /**
   * The configured folder: it must exist, be shared, be a folder and not be trashed.
   * Throws the client's coded failure.
   */
  const openFolder = (op: OperationContext) => drive.openFolder(op, config.folderId, FOLDER_FIELDS, FOLDER_SETTING);

  return {
    prefix: config.prefix,
    folderId: config.folderId,
    manifest: config.manifest,

    /** The art keys of a scan (art-keys.ts), over its art folder and the source's own manifest. */
    keysOf(images: DriveImages, ownManifest: ArtKeysOptions['ownManifest']) {
      const { library, manifest } = config;
      return createArtKeys({ drive, settle, art: images, library, ownManifest, manifestName: manifest });
    },

    /** The art folder of a new scan; a folder that cannot be used fails the scan with the Drive code. */
    async beginScan(op: OperationContext): Promise<DriveImages> {
      const folder = await openFolder(op);
      const { prefix } = config;
      return createDriveImages({ drive, folderId: folder.id, prefix, driveId: folder.driveId, settle });
    },

    /** Why the folder cannot be used, or null (checkConnection). */
    async check(op: OperationContext): Promise<FolderProblem | null> {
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
 * The warning about files committed below the art prefix (they are never read), or null.
 * @param committed folder-relative paths of blobs below the prefix
 * @param shown the repository-relative form
 */
export function committedArtWarning(
  prefix: string,
  committed: readonly string[],
  shown: (relative: string) => string,
): string | null {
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
 * @param file the repository-relative path
 */
export const shadowedMessage = (file: string): string =>
  `${file} is committed in Git but read from the Drive art folder; the Git file is ignored`;
