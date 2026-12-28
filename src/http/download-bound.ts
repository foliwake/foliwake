// The files a server process sends whole to its clients at once, pictures aside (docs/contracts/media-catalog.md §8,
// files-api.md "Download"). One may have any size and take an hour, so a download over the bound is refused at once and
// asked for again, instead of waiting for a turn. Two things are bounded: how many are on their way, and the bytes of
// files that a store holds whole in memory while it sends them. Most stores hold a few pieces of a file and count as
// nothing there; a file larger than all those bytes is taken alone.
// A browser that plays a recording decides itself how long its answer stays open, so players get a part of the places
// only: the others are left to whoever downloads.
import { BodyBudget } from '../files/upload/body-budget.js';
import { UploadProblem } from '../files/upload/problems.js';

export const DOWNLOADS_AT_ONCE = 16;
/** Of these, the most that players have at once. */
export const PLAYERS_AT_ONCE = 8;
export const DOWNLOADS_HELD_BYTES = 128 * 1024 * 1024;

/** How long a client waits before it asks again, in seconds. */
const RETRY_AFTER_S = 10;

const busy = (code: string, message: string) => new UploadProblem(503, code, message, { retryAfter: RETRY_AFTER_S });

const BUSY = () => busy('DOWNLOADS_BUSY', 'Other files are being downloaded; ask again shortly.');

const PLAYERS_BUSY = () =>
  busy('PLAYERS_BUSY', 'The server sends as many recordings to players as it can at once; try again shortly.');

export class DownloadBound {
  #running = 0;
  #players = 0;
  readonly #atOnce: number;
  readonly #held: BodyBudget;
  readonly #playersAtOnce: number;

  constructor(atOnce = DOWNLOADS_AT_ONCE, heldBytes = DOWNLOADS_HELD_BYTES, playersAtOnce = PLAYERS_AT_ONCE) {
    this.#atOnce = atOnce;
    this.#held = new BodyBudget(heldBytes);
    this.#playersAtOnce = playersAtOnce;
  }

  /**
   * Runs `work`, which sends one file, or refuses it. It calls `hold` with the bytes of the file that the store will
   * keep in memory, once it knows them; that refuses too. Nothing is waited for here: `work` watches all its waits, the
   * one for that number included, so the place it has is given back. `isPlayer`: it is sent to a player.
   */
  async run<T>(work: (hold: (bytes: number) => void) => Promise<T>, isPlayer = false): Promise<T> {
    if (this.#running >= this.#atOnce) throw BUSY();
    if (isPlayer && this.#players >= this.#playersAtOnce) throw PLAYERS_BUSY();
    const players = isPlayer ? 1 : 0;
    this.#running += 1;
    this.#players += players;
    let release = () => {};
    let isOver = false;
    const hold = (bytes: number): void => {
      if (bytes === 0 || isOver) return; // the number came after the work was given up
      const taken = this.#held.reserve(bytes);
      if (taken === null) throw BUSY();
      release = taken;
    };
    try {
      return await work(hold);
    } finally {
      isOver = true;
      release();
      this.#running -= 1;
      this.#players -= players;
    }
  }
}

/** The bound of this process, whichever of its listeners and routes a request reaches. */
export const downloads = new DownloadBound();
