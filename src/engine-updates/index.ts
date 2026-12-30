// The check for a newer engine, by `foliwake server` only: some time after its start, then once a day. What it learned
// is in memory only. It never delays a start, a page or a stop, and a failure changes nothing but what the owner reads
// in the account menu.
import { type Env, setting } from '@foliwake/release-formats/brand';

import { type EngineIdentity, engineIdentity } from '../shared/engine-identity.js';
import { type ReleaseFeed, isOlderFeed, parseFeed } from './feed.js';
import { followedImage } from './followed-image.js';
import { type EngineNotice, noticeOf } from './notice.js';
import { FeedFailure, requestFeed } from './request.js';

/** Whether a server checks when FOLIWAKE_NO_UPDATE_CHECK is not set. This is the only place that says so. */
export const CHECKS_BY_DEFAULT = true;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** The first check comes this long after the start, so that servers that start together do not ask together. */
const FIRST_FROM_MS = 10 * MINUTE_MS;
const FIRST_TO_MS = 60 * MINUTE_MS;
/** An answer that no later check confirmed is forgotten after this. */
const FORGOTTEN_AFTER_MS = 14 * DAY_MS;

/** `none`: this process never checks (`foliwake admin`). Times are ISO 8601. */
export type CheckState =
  | { state: 'none' }
  | { state: 'off' }
  | { state: 'waiting' }
  | { state: 'checked'; at: string }
  | { state: 'failed'; since: string };

/** `GET /api/engine-updates`. */
export interface EngineUpdatesView {
  check: CheckState;
  notice: EngineNotice | null;
}

export interface EngineUpdates {
  view(): EngineUpdatesView;
  /** Ends a request that runs; none starts afterwards. */
  stop(): void;
}

export interface EngineUpdatesOptions {
  log: (line: string) => void;
  env?: Env;
  identity?: Pick<EngineIdentity, 'position'>;
  /** The list's text; null: there is no release yet. */
  request?: (options: { signal: AbortSignal }) => Promise<string | null>;
  /** From 0 to 1: where in the time for the first check it lies. */
  random?: () => number;
}

/** `1` turns the check off, and so does anything else but `0`: a person who sets it wants no request. */
export function isCheckOn(env: Env): boolean {
  const value = setting('NO_UPDATE_CHECK', env) ?? '';
  return value === '' ? CHECKS_BY_DEFAULT : value === '0';
}

const view = (state: 'none' | 'off'): EngineUpdatesView => ({ check: { state }, notice: null });

/** Of a process that has no check. */
export const NO_UPDATES: EngineUpdates = { view: () => view('none'), stop: () => {} };

/** What the checks have found so far. */
class Findings {
  #feed: ReleaseFeed | null = null;
  #confirmedAt = 0;
  #check: CheckState = { state: 'waiting' };

  /** Takes an answer, or refuses all of it. */
  take(text: string | null): void {
    const feed = text === null ? null : parseFeed(text);
    if (text !== null && feed === null) throw new FeedFailure('the answer is not a right list of releases');
    if (this.#feed && (feed === null || isOlderFeed(feed, this.#feed))) {
      throw new FeedFailure('the answer is older than the one before');
    }
    this.#feed = feed;
    this.#confirmedAt = Date.now();
    this.#check = { state: 'checked', at: new Date().toISOString() };
  }

  /** Whether this failure is the first after a success or the start: only that one is worth a line in the log. */
  fail(): boolean {
    if (this.#check.state === 'failed') return false;
    this.#check = { state: 'failed', since: new Date().toISOString() };
    return true;
  }

  get check(): CheckState {
    return this.#check;
  }

  get feed(): ReleaseFeed | null {
    if (Date.now() - this.#confirmedAt > FORGOTTEN_AFTER_MS) this.#feed = null;
    return this.#feed;
  }
}

/** Runs `check` after `firstMs` and then daily, until the function it returns is called. */
function daily(check: () => Promise<void>, firstMs: number): () => void {
  let timer: NodeJS.Timeout;
  const after = (ms: number): void => {
    timer = setTimeout(() => {
      after(DAY_MS);
      void check();
    }, ms);
    timer.unref();
  };
  after(firstMs);
  return () => clearTimeout(timer);
}

export function startEngineUpdates({
  log,
  env = process.env,
  identity = engineIdentity(),
  request = requestFeed,
  random = Math.random,
}: EngineUpdatesOptions): EngineUpdates {
  if (!isCheckOn(env)) return { view: () => view('off'), stop: () => {} };
  const findings = new Findings();
  const stopping = new AbortController();
  const followed = followedImage(env);

  async function check(): Promise<void> {
    try {
      findings.take(await request({ signal: stopping.signal }));
    } catch (error) {
      if (stopping.signal.aborted || !findings.fail()) return;
      const why = error instanceof FeedFailure ? error.message : 'unexpected error';
      log(`The check for a newer engine failed (${why}). It runs again once a day; nothing else depends on it.`);
    }
  }

  const stopTimer = daily(check, FIRST_FROM_MS + random() * (FIRST_TO_MS - FIRST_FROM_MS));
  return {
    view: () => {
      const { feed, check: state } = findings;
      return { check: state, notice: feed && noticeOf(feed, identity.position, followed) };
    },
    stop: () => {
      stopTimer();
      stopping.abort();
    },
  };
}
