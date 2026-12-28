// The files of the media catalog that `foliwake dev` fetches into the user's cache (dev-linked-cache.ts), a few at a
// time for the whole server. Each is fetched once, however many requests wait for it. A request that is gone waits no
// more: a file that nobody waits for leaves the queue, and one whose fetch began is finished, since a player leaves
// and asks again all the time. Files that a storage on this computer holds whole while it sends them count in the one
// budget of this process for that (http/download-bound.ts).
import { Readable } from 'node:stream';

import { type LocalFile, OriginalUnavailable } from '../catalog/index.js';
import type { AssetVersion } from '../content/page-assets.js';
import type { BlobCache } from '../files/local/blob-cache.js';
import { UploadProblem } from '../files/upload/problems.js';
import { downloads } from '../http/download-bound.js';
import { IdleWatch, unlessAborted } from '../shared/idle-watch.js';
import { turns } from '../shared/turns.js';
import { watchedPieces } from '../shared/watched-pieces.js';
import { NotFound } from './local-code.js';

/** How many files are on their way at once. */
export const FETCHES_AT_ONCE = 4;

/** How long a server may send nothing. */
const IDLE_MS = 30_000;

/** The file as the present site has it, with the sign-in of now; null: it may not be sent any more. */
export type FileNow = () => Promise<LocalFile | null>;

export interface LinkedFetches {
  /** Settles once the file is in the cache, or cannot be had. `gone`: this request waits no more. */
  bring(version: AssetVersion, fileNow: FileNow, gone: AbortSignal): Promise<void>;
  /** Ends every fetch; settles once nothing of an unfinished one is left. */
  stop(): Promise<void>;
}

/** One file that is fetched, or waits for its turn. */
interface Fetch {
  result: Promise<void>;
  waiting: number;
  hasTurn: boolean;
  /** Aborted when nobody waits before its turn. */
  abandoned: AbortController;
}

const silent = (): Error => new Error(`the server sent nothing for ${IDLE_MS / 1000} seconds`);

/** The pieces of the file from its server, and an error as soon as they are more than the file has. */
async function* fetchedPieces(file: LocalFile, watch: IdleWatch): AsyncGenerator<Uint8Array> {
  let left = file.version.bytes;
  for await (const piece of watchedPieces(() => file.pieces(watch), watch, silent)) {
    left -= piece.byteLength;
    if (left < 0) throw new OriginalUnavailable('other');
    yield piece;
  }
}

/** The bound of this process refused the file: it is asked for again. */
const asBusy = (error: unknown): unknown => (error instanceof UploadProblem ? new OriginalUnavailable('busy') : error);

export function linkedFetches(cache: BlobCache): LinkedFetches {
  const stopping = new AbortController();
  const inTurn = turns(FETCHES_AT_ONCE);
  /** By SHA-256. */
  const running = new Map<string, Fetch>();

  /** Asked when its turn has come: while it waited, the site may have been built again, or the sign-in be another. */
  async function fetchFile({ sha256, bytes }: AssetVersion, fileNow: FileNow): Promise<void> {
    const file = await unlessAborted(fileNow(), stopping.signal);
    if (file === null) throw new NotFound();
    const watch = new IdleWatch(stopping.signal, IDLE_MS);
    await downloads.run(async (hold) => {
      hold(await watch.during(() => file.held(), silent));
      await cache.put(sha256, bytes, Readable.from(fetchedPieces(file, watch)));
    });
  }

  function begin(version: AssetVersion, fileNow: FileNow): Fetch {
    const { sha256 } = version;
    const abandoned = new AbortController();
    const fetch: Fetch = { result: Promise.resolve(), waiting: 0, hasTurn: false, abandoned };
    const work = () => {
      fetch.hasTurn = true;
      return fetchFile(version, fileNow);
    };
    fetch.result = inTurn(AbortSignal.any([abandoned.signal, stopping.signal]), work)
      .catch((error: unknown) => Promise.reject(asBusy(error)))
      .finally(() => forget(sha256, fetch));
    fetch.result.catch(() => {}); // everybody who waited may be gone
    running.set(sha256, fetch);
    return fetch;
  }

  function forget(sha256: string, fetch: Fetch): void {
    if (running.get(sha256) === fetch) running.delete(sha256);
  }

  function leave(sha256: string, fetch: Fetch): void {
    fetch.waiting -= 1;
    if (fetch.waiting > 0 || fetch.hasTurn) return;
    forget(sha256, fetch); // the next request begins another one
    fetch.abandoned.abort(new Error('nobody waits for the file'));
  }

  async function bring(version: AssetVersion, fileNow: FileNow, gone: AbortSignal): Promise<void> {
    const { sha256 } = version;
    const fetch = running.get(sha256) ?? begin(version, fileNow);
    fetch.waiting += 1;
    try {
      await unlessAborted(fetch.result, gone);
    } finally {
      leave(sha256, fetch);
    }
  }

  async function stop(): Promise<void> {
    stopping.abort(new Error('foliwake dev stops'));
    await Promise.allSettled([...running.values()].map(({ result }) => result));
  }

  return { bring, stop };
}
