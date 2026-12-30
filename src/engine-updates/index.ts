// The check for a newer engine, by `foliwake server` only: some time after its start, and once a day, however often the
// server starts. It never delays a start, a page or a stop, and a failure changes nothing but what the owner reads.
import { type Env, setting } from '@foliwake/release-formats/brand';

import { type EngineIdentity, engineIdentity } from '../shared/engine-identity.js';
import { parseFeed } from './feed.js';
import { followedImage } from './followed-image.js';
import { type Answer, readMemory, updateMemory } from './memory.js';
import { type EngineNotice, noticeOf } from './notice.js';
import { FeedFailure, requestFeed } from './request.js';

/** Whether a server checks when FOLIWAKE_NO_UPDATE_CHECK is not set. This is the only place that says so. */
export const CHECKS_BY_DEFAULT = true;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** The first check comes this long after the start, so that servers that start together do not ask together. */
const FIRST_FROM_MS = 10 * MINUTE_MS;
const FIRST_TO_MS = 60 * MINUTE_MS;

/** An answer is forgotten after this, when no later one came. */
const FORGOTTEN_AFTER_MS = 14 * DAY_MS;

/**
 * What the server can say of newer engines. `none`: this process never checks (`foliwake admin`). `known`: it had a
 * good answer at `asOf`. `unknown`: it has none, or the last one, at `since`, is too old. Times are ISO 8601.
 */
export type EngineStatus =
  { state: 'none' } | { state: 'off' } | { state: 'known'; asOf: string } | { state: 'unknown'; since: string | null };

/** `GET /api/engine-updates`. `notice` null while the status is `known`: there is no newer release. */
export interface EngineUpdatesView {
  status: EngineStatus;
  notice: EngineNotice | null;
}

export interface EngineUpdates {
  view(): EngineUpdatesView;
  /** Ends a request that runs; none starts afterwards. */
  stop(): void;
}

export interface EngineUpdatesOptions {
  log: (line: string) => void;
  /** The server's data folder, where the time of the last request and the last answer are kept. */
  dataDir: string;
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

const silent = (state: 'none' | 'off'): EngineUpdates => ({
  view: () => ({ status: { state }, notice: null }),
  stop: () => {},
});

/** Of a process that has no check. */
export const NO_UPDATES = silent('none');

/** Only an engine that is a release, or was built after one, has a version that begins with a number. */
const namesRelease = ({ version }: Pick<EngineIdentity, 'version'>): boolean => /^\d/.test(version);

/** The answer in `text`; null means that there is no release yet, which `hasRelease` can know better. */
function answerIn(text: string | null, hasRelease: boolean): Answer {
  if (text === null && hasRelease) throw new FeedFailure('the list of releases is gone');
  const feed = text === null ? null : parseFeed(text);
  if (text !== null && feed === null) throw new FeedFailure('the answer is not a right list of releases');
  return { at: Date.now(), feed };
}

/** What a server knows, in memory and in the file of its data folder, which another server may share. */
class Knowledge {
  #answer: Answer | null = null;
  #askedAt: number | null = null;
  #cannotRemember = false;

  constructor(
    private readonly dataDir: string,
    private readonly log: (line: string) => void,
  ) {}

  /** The newest answer, here or in the file. */
  get answer(): Answer | null {
    const { answer } = readMemory(this.dataDir);
    if (answer && answer.at > (this.#answer?.at ?? 0)) this.#answer = answer;
    return this.#answer;
  }

  /** How long until a day has passed since the last request, of this server or another one. */
  get waitMs(): number {
    const askedAt = Math.max(readMemory(this.dataDir).askedAt ?? 0, this.#askedAt ?? 0);
    return Math.max(0, askedAt + DAY_MS - Date.now());
  }

  /** Notes a request that is about to be made. False: it must not be made. */
  mayAsk(): boolean {
    if (this.waitMs > 0) return false;
    const isKept = updateMemory(this.dataDir, { askedAt: Date.now() });
    if (!isKept && !this.#cannotRemember) {
      this.log('The check for a newer engine cannot remember when it ran: it runs once now, and not again.');
    }
    this.#cannotRemember = !isKept;
    if (!isKept && this.#askedAt !== null) return false;
    this.#askedAt = Date.now();
    return true;
  }

  keep(answer: Answer): void {
    this.#answer = answer;
    updateMemory(this.dataDir, { answer });
  }
}

function statusOf(answer: Answer | null): EngineStatus {
  if (answer === null) return { state: 'unknown', since: null };
  const at = new Date(answer.at).toISOString();
  const isOver = Date.now() - answer.at > FORGOTTEN_AFTER_MS;
  return isOver ? { state: 'unknown', since: at } : { state: 'known', asOf: at };
}

export function startEngineUpdates({
  log,
  dataDir,
  env = process.env,
  identity = engineIdentity(),
  request = requestFeed,
  random = Math.random,
}: EngineUpdatesOptions): EngineUpdates {
  if (!isCheckOn(env)) return silent('off');
  const knowledge = new Knowledge(dataDir, log);
  const stopping = new AbortController();
  const followed = followedImage(env);
  let timer: NodeJS.Timeout;
  let hasFailed = false;

  async function check(): Promise<void> {
    if (!knowledge.mayAsk()) return;
    try {
      const text = await request({ signal: stopping.signal });
      knowledge.keep(answerIn(text, namesRelease(identity) || Boolean(knowledge.answer?.feed)));
      hasFailed = false;
    } catch (error) {
      if (stopping.signal.aborted || hasFailed) return;
      hasFailed = true;
      const why = error instanceof FeedFailure ? error.message : 'unexpected error';
      log(`The check for a newer engine failed (${why}). It runs again once a day; nothing else depends on it.`);
    }
  }

  const checkAfter = (ms: number): void => {
    if (stopping.signal.aborted) return;
    timer = setTimeout(() => void check().then(() => checkAfter(knowledge.waitMs || DAY_MS)), ms);
    timer.unref();
  };
  checkAfter(Math.max(FIRST_FROM_MS + random() * (FIRST_TO_MS - FIRST_FROM_MS), knowledge.waitMs));

  return {
    view: () => {
      const { answer } = knowledge;
      const status = statusOf(answer);
      const feed = status.state === 'known' ? answer?.feed : null;
      return { status, notice: feed ? noticeOf(feed, identity.position, followed) : null };
    },
    stop: () => {
      stopping.abort();
      clearTimeout(timer);
    },
  };
}
