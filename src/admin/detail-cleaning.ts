// Looks after the long lists of old operations for as long as the server runs: some minutes after its start and every
// six hours, one site after the other (src/operations/detail-removal/look-after.ts). A site where somebody works is
// tried again sooner, each time after a longer and varying delay, so that it does not always meet the same work.
import { doInChild } from '../operations/detail-removal/look-in-child.js';
import type { Look } from '../operations/detail-removal/look-after.js';

const MINUTE_MS = 60 * 1000;
const FIRST_AFTER_MS = 10 * MINUTE_MS;
const EVERY_MS = 6 * 60 * MINUTE_MS;
const RETRY_AFTER_MS = 10 * MINUTE_MS;

export interface DetailCleaningOptions {
  /** The sites to look after, asked for on every pass: the configuration can change. */
  sites(): Promise<Array<{ id: string }>>;
  /** One look at a site; null: there is no such site any more. */
  look(site: string, signal: AbortSignal): Promise<Look | null>;
  log?: (text: string) => void;
  /** From 0 to 1: where in the time for a retry it lies. */
  random?: () => number;
}

export interface DetailCleaning {
  /** One pass over all sites, for tests; the timer calls the same. */
  runOnce(): Promise<void>;
  /** Ends a look after the batch that is being done; none starts afterwards. */
  stop(): Promise<void>;
}

/** Every look reads its configuration anew: the server may have changed it. */
export const lookByConfig = (configFile: string): DetailCleaningOptions['look'] => {
  return (site, signal) => doInChild({ configFile, site, task: { kind: 'look' } }, signal);
};

/** Somebody worked on the site, or changed something: that can be over soon. */
const isWorthRetry = ({ result, blocker }: Look): boolean =>
  result === 'busy' || result === 'changed' || (result === 'blocked' && blocker?.reason === 'unfinished');

/** From the delay to twice the delay, which doubles with each retry; null: the next pass comes sooner. */
function retryDelay(retries: number, random: () => number): number | null {
  const delay = RETRY_AFTER_MS * 2 ** retries * (1 + random());
  return delay < EVERY_MS ? delay : null;
}

function removedLine({ site, removed }: Look): string | null {
  if (removed === null || removed.batches === 0) return null;
  const operations = removed.previews + removed.publications + removed.syncs;
  const size = `${(removed.bytes / 1e6).toFixed(1)} MB`;
  return `[operations] site ${site}: the long lists of ${operations} old operation(s) were removed, ${size}`;
}

/** What is wrong with a site, when that is no matter of waiting. */
function problemOf({ result, reason, blocker, isLockForeign }: Look): string | null {
  if (isLockForeign && blocker?.reason === 'other-site') return reason; // the lock is that site's
  if (isLockForeign)
    return `${reason}. If that process is surely gone, \`foliwake operation recover --break-lock\` helps`;
  if (result === 'held') return reason;
  const isWaiting = result === 'blocked' && blocker?.reason === 'unfinished';
  if (isWaiting || (result !== 'blocked' && result !== 'failed')) return null;
  const operation = blocker?.operation ? `operation ${blocker.operation}: ` : '';
  return `${operation}${reason ?? result}`;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

class Cleaning implements DetailCleaning {
  readonly #stopping = new AbortController();
  /** Looks follow each other: never two at once. */
  #last: Promise<void> = Promise.resolve();
  readonly #retries = new Map<string, NodeJS.Timeout>();
  readonly #saidProblems = new Map<string, string>();
  readonly #timers: NodeJS.Timeout[];
  readonly #log: (text: string) => void;
  readonly #random: () => number;

  constructor(private readonly options: DetailCleaningOptions) {
    this.#log = options.log ?? console.error;
    this.#random = options.random ?? Math.random;
    this.#timers = [
      setTimeout(() => void this.runOnce(), FIRST_AFTER_MS),
      setInterval(() => void this.runOnce(), EVERY_MS),
    ];
    for (const timer of this.#timers) timer.unref();
  }

  async runOnce(): Promise<void> {
    try {
      for (const { id } of await this.options.sites()) await this.#lookInTurn(id, 0);
    } catch (error) {
      this.#log(`[operations] the old operations could not be looked at: ${reasonOf(error)}`);
    }
  }

  async stop(): Promise<void> {
    this.#stopping.abort();
    for (const timer of [...this.#timers, ...this.#retries.values()]) clearTimeout(timer);
    await this.#last;
  }

  #lookInTurn(site: string, retries: number): Promise<void> {
    this.#last = this.#last.then(() => this.#look(site, retries));
    return this.#last;
  }

  async #look(site: string, retries: number): Promise<void> {
    const { signal } = this.#stopping;
    if (signal.aborted) return;
    clearTimeout(this.#retries.get(site));
    try {
      const look = await this.options.look(site, signal);
      if (look !== null) this.#note(look, retries);
    } catch (error) {
      this.#sayOnce(site, reasonOf(error));
    }
  }

  #note(look: Look, retries: number): void {
    const line = removedLine(look);
    if (line !== null) this.#log(line);
    if (this.#stopping.signal.aborted) return;
    this.#sayOnce(look.site, problemOf(look));
    if (isWorthRetry(look)) this.#retryLater(look.site, retries);
  }

  /** The same problem comes with every look: the log has it once, until it changes. */
  #sayOnce(site: string, problem: string | null): void {
    if (problem === null) {
      this.#saidProblems.delete(site);
      return;
    }
    if (this.#saidProblems.get(site) === problem) return;
    this.#saidProblems.set(site, problem);
    this.#log(`[operations] site ${site}: nothing can be removed from its old operations: ${problem}`);
  }

  #retryLater(site: string, retries: number): void {
    const delay = retryDelay(retries, this.#random);
    if (delay === null) return;
    const timer = setTimeout(() => void this.#lookInTurn(site, retries + 1), delay);
    timer.unref();
    this.#retries.set(site, timer);
  }
}

export const startDetailCleaning = (options: DetailCleaningOptions): DetailCleaning => new Cleaning(options);
