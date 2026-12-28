// The files of the media catalog that `foliwake dev` sends, on this computer (docs/contracts/media-catalog.md §6.2):
// the user's cache of stored files (files/local/blob-cache.ts), which `foliwake asset fetch` fills too. A file that is not
// there is fetched when a browser first asks for it, once however many ask, and it gets its name in the cache only
// after its size and SHA-256 were checked. Nobody who leaves ends a fetch: a player leaves and asks again all the time.
// What is in the cache is no permission to send it: that is asked before (dev-site.ts).
import type { FileHandle } from 'node:fs/promises';
import { open, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';

import { type LocalFile, OriginalUnavailable } from '../catalog/index.js';
import { openBlobCache } from '../files/local/blob-cache.js';
import { IdleWatch } from '../shared/idle-watch.js';
import { watchedPieces } from '../shared/watched-pieces.js';
import { identityOf } from './file-identity.js';

/** The largest file that is fetched because a browser asked for it: 200 MB. */
export const FETCHED_MAX_BYTES = 200_000_000;

/** How long a server may send nothing. */
const IDLE_MS = 30_000;

/** The file is not on this computer, and it is too large to be fetched unasked. */
export class TooLargeToFetch extends Error {}

/** A file of the cache, open; the caller closes it. */
export interface HeldFile {
  handle: FileHandle;
  isUnchanged(): Promise<boolean>;
}

export interface LinkedCache {
  /** The file, fetched first when it is not here. Throws TooLargeToFetch, or why the file cannot be had. */
  open(file: LocalFile): Promise<HeldFile>;
  /** Ends every fetch; settles once nothing of an unfinished one is left. */
  stop(): Promise<void>;
}

const silent = (): Error => new Error(`the server sent nothing for ${IDLE_MS / 1000} seconds`);

/** The pieces of the file from its server, and an error as soon as they are more than the file has. */
async function* fetchedPieces(file: LocalFile, stopping: AbortSignal): AsyncGenerator<Uint8Array> {
  const watch = new IdleWatch(stopping, IDLE_MS);
  let left = file.version.bytes;
  for await (const piece of watchedPieces(() => file.pieces(watch), watch, silent)) {
    left -= piece.byteLength;
    if (left < 0) throw new OriginalUnavailable('other');
    yield piece;
  }
}

export function linkedCache(): LinkedCache {
  const cache = openBlobCache();
  const stopping = new AbortController();
  /** SHA-256 → what the file was when its bytes were checked: each is read whole once, not for every range. */
  const checked = new Map<string, string>();
  /** The files that are being checked or fetched, by SHA-256. */
  const running = new Map<string, Promise<void>>();

  async function isChecked(sha256: string): Promise<boolean> {
    const found = await stat(cache.pathOf(sha256)).catch(() => null);
    return found !== null && checked.get(sha256) === identityOf(found);
  }

  async function bring(file: LocalFile): Promise<void> {
    const { sha256, bytes } = file.version;
    if (!(await cache.verified(sha256, bytes))) {
      if (bytes > FETCHED_MAX_BYTES) throw new TooLargeToFetch();
      await cache.put(sha256, bytes, Readable.from(fetchedPieces(file, stopping.signal)));
    }
    checked.set(sha256, identityOf(await stat(cache.pathOf(sha256))));
  }

  function hold(file: LocalFile): Promise<void> {
    const { sha256 } = file.version;
    const before = running.get(sha256);
    if (before !== undefined) return before;
    const started = bring(file).finally(() => running.delete(sha256));
    running.set(sha256, started);
    return started;
  }

  async function openHeld(file: LocalFile): Promise<HeldFile> {
    const { sha256 } = file.version;
    if (running.has(sha256) || !(await isChecked(sha256))) await hold(file);
    const identity = checked.get(sha256);
    const handle = await open(cache.pathOf(sha256), 'r');
    return { handle, isUnchanged: async () => identityOf(await handle.stat()) === identity };
  }

  async function stop(): Promise<void> {
    stopping.abort(new Error('foliwake dev stops'));
    await Promise.allSettled(running.values());
  }

  return { open: openHeld, stop };
}
