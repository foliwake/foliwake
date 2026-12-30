// The check for a newer engine, by `foliwake server` only: some time after its start, and once a day, however often the
// server starts. It never delays a start, a page or a stop, and a failure changes nothing but what the owner reads.
import { type Env, setting } from '@foliwake/release-formats/brand';

import { type EngineIdentity, engineIdentity } from '../shared/engine-identity.js';
import { type CheckState, Findings } from './findings.js';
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

/** `GET /api/engine-updates`. */
export interface EngineUpdatesView {
  check: CheckState;
  /** `asOf`: when the list it rests on was last confirmed. */
  notice: (EngineNotice & { asOf: string }) | null;
}

export interface EngineUpdates {
  view(): EngineUpdatesView;
  /** Ends a request that runs; none starts afterwards. */
  stop(): void;
}

export interface EngineUpdatesOptions {
  log: (line: string) => void;
  /** The server's data folder, where the time of the last request is kept; null: nowhere. */
  dataDir: string | null;
  env?: Env;
  identity?: Pick<EngineIdentity, 'position' | 'version'>;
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

/** Not soon after the start, and not within a day of the last request of an earlier run. */
function firstDelay(attemptedAt: number | null, random: number): number {
  const afterStart = FIRST_FROM_MS + random * (FIRST_TO_MS - FIRST_FROM_MS);
  return attemptedAt === null ? afterStart : Math.max(afterStart, attemptedAt + DAY_MS - Date.now());
}

/** Only an engine that is a release, or was built after one, has a version that begins with a number. */
const namesRelease = ({ version }: Pick<EngineIdentity, 'version'>): boolean => /^\d/.test(version);

export function startEngineUpdates({
  log,
  dataDir,
  env = process.env,
  identity = engineIdentity(),
  request = requestFeed,
  random = Math.random,
}: EngineUpdatesOptions): EngineUpdates {
  if (!isCheckOn(env)) return { view: () => view('off'), stop: () => {} };
  const findings = new Findings(dataDir, namesRelease(identity));
  const stopping = new AbortController();
  const followed = followedImage(env);

  async function check(): Promise<void> {
    findings.noteAttempt();
    try {
      findings.take(await request({ signal: stopping.signal }));
    } catch (error) {
      if (stopping.signal.aborted || !findings.fail()) return;
      const why = error instanceof FeedFailure ? error.message : 'unexpected error';
      log(`The check for a newer engine failed (${why}). It runs again once a day; nothing else depends on it.`);
    }
  }

  const stopTimer = daily(check, firstDelay(findings.attemptedAt, random()));
  return {
    view: () => {
      const { feed, check: state, confirmedAt } = findings;
      const notice = feed && noticeOf(feed, identity.position, followed);
      return { check: state, notice: notice && confirmedAt ? { ...notice, asOf: confirmedAt } : null };
    },
    stop: () => {
      stopTimer();
      stopping.abort();
    },
  };
}
