// The files of the media catalog that `foliwake dev` sends, on this computer (docs/contracts/media-catalog.md §6.2):
// the user's cache of stored files (files/local/blob-cache.ts), which `foliwake asset fetch` fills too. A file that
// is not there is fetched first (dev-linked-fetches.ts). Every file is hashed through the handle that it is then sent
// from, a fetched one too, once for as long as it is the same file (file-identity.ts). What is in the cache is no
// permission to send it: that is asked before and after (dev-linked.ts).
import { type FileHandle, open, rm, stat } from 'node:fs/promises';

import type { LocalFile } from '../catalog/index.js';
import type { AssetVersion } from '../content/page-assets.js';
import { openBlobCache } from '../files/local/blob-cache.js';
import { type FileNow, linkedFetches } from './dev-linked-fetches.js';
import { identityOf, sha256OfHandle } from './file-identity.js';

/** The largest file that is fetched because a browser asked for it: 200 MB. */
export const FETCHED_MAX_BYTES = 200_000_000;

/** The file is not on this computer, and it is too large to be fetched unasked. */
export class TooLargeToFetch extends Error {}

/** A file of the cache, open, whose bytes were compared with its version; the caller closes it. */
export interface HeldFile {
  handle: FileHandle;
  /** Whether it is still what was compared. */
  isUnchanged(): Promise<boolean>;
}

export interface LinkedCache {
  /**
   * The file, fetched first when it is not here. Throws TooLargeToFetch, NotFound when it may not be fetched any more,
   * why it cannot be had, or the reason of `gone`.
   */
  open(file: LocalFile, fileNow: FileNow, gone: AbortSignal): Promise<HeldFile>;
  /** Ends every fetch; settles once nothing of an unfinished one is left. */
  stop(): Promise<void>;
}

/** Compares open files with the versions they stand for; each file is read once while it stays the same. */
function fileProofs() {
  /** SHA-256 → the identity of the file last found to have it. */
  const proved = new Map<string, string>();
  /** The comparisons on their way, by SHA-256 and identity: requests for one file share one. */
  const running = new Map<string, Promise<boolean>>();

  async function compare(handle: FileHandle, version: AssetVersion, identity: string): Promise<boolean> {
    if ((await sha256OfHandle(handle, version.bytes)) !== version.sha256) return false;
    if (identityOf(await handle.stat()) !== identity) return false; // written to while it was read
    proved.set(version.sha256, identity);
    return true;
  }

  return async (handle: FileHandle, version: AssetVersion, identity: string): Promise<boolean> => {
    if (proved.get(version.sha256) === identity) return true;
    const key = `${version.sha256} ${identity}`;
    const comparing = running.get(key) ?? compare(handle, version, identity).finally(() => running.delete(key));
    running.set(key, comparing);
    return comparing;
  };
}

export function linkedCache(): LinkedCache {
  const cache = openBlobCache();
  const fetches = linkedFetches(cache);
  const isProved = fileProofs();

  /** Removes a damaged file, but no other that was put in its place meanwhile. */
  async function removeDamaged(place: string, identity: string): Promise<void> {
    const now = await stat(place).catch(() => null);
    if (now !== null && identityOf(now) === identity) await rm(place, { force: true });
  }

  /** The file as it is here now; null without one, or with one that has other bytes. */
  async function openHere({ version }: LocalFile): Promise<HeldFile | null> {
    const place = cache.pathOf(version.sha256);
    const handle = await open(place, 'r').catch(() => null);
    if (handle === null) return null;
    let isRight = false;
    try {
      const found = await handle.stat();
      const identity = identityOf(found);
      isRight = found.size === version.bytes && (await isProved(handle, version, identity));
      if (isRight) return { handle, isUnchanged: async () => identityOf(await handle.stat()) === identity };
      await removeDamaged(place, identity);
      return null;
    } finally {
      if (!isRight) await handle.close();
    }
  }

  async function openFile(file: LocalFile, fileNow: FileNow, gone: AbortSignal): Promise<HeldFile> {
    const here = await openHere(file);
    if (here !== null) return here;
    if (file.version.bytes > FETCHED_MAX_BYTES) throw new TooLargeToFetch();
    await fetches.bring(file.version, fileNow, gone);
    const fetched = await openHere(file);
    if (fetched === null) throw new Error('its copy on this computer was changed as it came');
    return fetched;
  }

  return { open: openFile, stop: fetches.stop };
}
