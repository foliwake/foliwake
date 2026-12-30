// What a server knows of newer engines between two checks, kept in memory and in the data folder (memory.ts).
import { type ReleaseFeed, contradicts, parseFeed } from './feed.js';
import { type Memory, readMemory, writeMemory } from './memory.js';
import { FeedFailure } from './request.js';

const DAY_MS = 24 * 60 * 60_000;
/** A list that no later check confirmed is forgotten after this. */
const FORGOTTEN_AFTER_MS = 14 * DAY_MS;

/** `none`: this process never checks (`foliwake admin`). Times are ISO 8601. */
export type CheckState =
  | { state: 'none' }
  | { state: 'off' }
  | { state: 'waiting' }
  | { state: 'checked'; at: string }
  /** `isOutdated`: for so long that nothing can be said of newer engines any more. */
  | { state: 'failed'; since: string; isOutdated: boolean };

const isOver = (at: string): boolean => Date.now() - Date.parse(at) > FORGOTTEN_AFTER_MS;

export class Findings {
  #memory: Memory;
  #feed: ReleaseFeed | null;

  constructor(
    private readonly dataDir: string | null,
    /** Whether the running engine names a release: then one exists, and "there is none yet" is wrong. */
    private readonly hasRelease: boolean,
  ) {
    this.#memory = readMemory(dataDir);
    this.#feed = this.#memory.feed === null ? null : parseFeed(this.#memory.feed);
  }

  #keep(change: Partial<Memory>): void {
    this.#memory = { ...this.#memory, ...change };
    writeMemory(this.dataDir, this.#memory);
  }

  get attemptedAt(): number | null {
    return this.#memory.attemptedAt === null ? null : Date.parse(this.#memory.attemptedAt);
  }

  /** Before the request, so that a server that ends during it does not ask again at once. */
  noteAttempt(): void {
    this.#keep({ attemptedAt: new Date().toISOString() });
  }

  /** Takes an answer, or refuses all of it. `text` null: there is no release yet. */
  take(text: string | null): void {
    const known = this.feed;
    if (text === null && (known !== null || this.hasRelease)) throw new FeedFailure('the list of releases is gone');
    const feed = text === null ? null : parseFeed(text);
    if (text !== null && feed === null) throw new FeedFailure('the answer is not a right list of releases');
    if (known && feed && contradicts(feed, known)) throw new FeedFailure('the answer contradicts the one before');
    this.#feed = feed;
    this.#keep({ feed: text, confirmedAt: new Date().toISOString(), failedSince: null });
  }

  /** Whether this failure is the first after a success: only that one is worth a line in the log. */
  fail(): boolean {
    if (this.#memory.failedSince !== null) return false;
    this.#keep({ failedSince: new Date().toISOString() });
    return true;
  }

  get check(): CheckState {
    const { confirmedAt, failedSince } = this.#memory;
    if (failedSince !== null) {
      return { state: 'failed', since: failedSince, isOutdated: isOver(confirmedAt ?? failedSince) };
    }
    return confirmedAt === null ? { state: 'waiting' } : { state: 'checked', at: confirmedAt };
  }

  /** The last right list; null when there is none, or it is too old. */
  get feed(): ReleaseFeed | null {
    const { confirmedAt } = this.#memory;
    return confirmedAt === null || isOver(confirmedAt) ? null : this.#feed;
  }

  get confirmedAt(): string | null {
    return this.#memory.confirmedAt;
  }
}
