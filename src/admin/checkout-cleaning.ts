// Keeps the code checkouts of the sites small for as long as `foliwake server` runs. Only those in its data folder:
// nobody but the server puts a checkout there, while any other place may be a person's own repository, which is never
// cleaned. The place is the sign, so checkouts of earlier versions count too. Every hour, one site after the other, a
// checkout with many packs is cleaned (src/publish/git-clean.ts). Only while nothing else uses the checkout: one
// that is in use waits for the next hour. A release that comes meanwhile waits for the cleaning, which has at most a
// minute. A checkout that could not be cleaned is left alone for a day.
import path from 'node:path';

import { FileLockBusy } from '../shared/file-lock.js';
import { type CleanOptions, type Cleaning, cleanCheckout, needsCleaning, packFolderOf } from '../publish/git-clean.js';
import { withFreeCheckout } from '../core/code/checkout.js';
import { realPlace } from '../sites/real-place.js';
import { verifyRepositoryBinding } from '../sites/repository.js';

const FIRST_AFTER_MS = 5 * 60 * 1000;
const EVERY_MS = 60 * 60 * 1000;
const AFTER_FAILURE_MS = 24 * 60 * 60 * 1000;

export interface CleanedSite {
  id: string;
  codeRoot: string;
  stateDir: string;
  /** The site's code repository; null for a site whose code is nowhere else, which is left alone. */
  repository: string | null;
}

export interface CheckoutCleaningOptions {
  /** The data folder of `foliwake server`; null for a server without one, which cleans nothing. */
  dataDir: string | null;
  /** The sites to look after, asked for on every pass: the configuration can change. */
  sites(): Promise<CleanedSite[]>;
  log?: (text: string) => void;
  now?: () => number;
  clean?: (codeRoot: string, options: CleanOptions) => Promise<Cleaning | null>;
  /** Refuses a folder that is not the site's checkout. */
  verify?: (site: CleanedSite) => Promise<unknown>;
}

export interface CheckoutCleaning {
  /** One pass, for tests; the timer calls the same. */
  runOnce(): Promise<void>;
  stop(): Promise<void>;
}

/** Whether `place` is really below `folder`, with all links followed. */
async function isInside(folder: string, place: string): Promise<boolean> {
  const relative = path.relative(await realPlace(folder), await realPlace(place));
  return relative !== '' && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
}

const megabytes = (bytes: number): string => `${Math.ceil(bytes / 1e6)} MB`;
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function startCheckoutCleaning(options: CheckoutCleaningOptions): CheckoutCleaning {
  const {
    dataDir,
    sites,
    log = console.error,
    now = Date.now,
    clean = cleanCheckout,
    verify = verifyRepositoryBinding,
  } = options;
  const stopping = new AbortController();
  const failedAt = new Map<string, number>();
  let running: Promise<void> | null = null;

  const isResting = (site: CleanedSite): boolean => {
    const at = failedAt.get(site.id);
    return at !== undefined && now() - at < AFTER_FAILURE_MS;
  };

  async function cleanSite(site: CleanedSite, folder: string): Promise<void> {
    const { id, codeRoot } = site;
    if (!(await isInside(folder, packFolderOf(codeRoot))) || !(await needsCleaning(codeRoot))) return;
    const done = await withFreeCheckout(site, async () => {
      await verify(site);
      return clean(codeRoot, { signal: stopping.signal });
    });
    failedAt.delete(id);
    if (done === null || done.bytesAfter === done.bytesBefore) return;
    const [before, after] = [megabytes(done.bytesBefore), megabytes(done.bytesAfter)];
    log(`[code] site ${id}: its Git checkout was cleaned, ${before} to ${after}`);
  }

  function noteFailure(id: string, error: unknown): void {
    if (error instanceof FileLockBusy || stopping.signal.aborted) return;
    failedAt.set(id, now());
    log(`[code] site ${id}: its Git checkout could not be cleaned (again in a day): ${reasonOf(error)}`);
  }

  async function pass(): Promise<void> {
    if (dataDir === null) return;
    for (const site of await sites()) {
      if (stopping.signal.aborted) return;
      if (site.repository === null || isResting(site)) continue;
      await cleanSite(site, dataDir).catch((error: unknown) => noteFailure(site.id, error));
    }
  }

  function runOnce(): Promise<void> {
    running ??= pass()
      .catch((error: unknown) => log(`[code] the Git checkouts could not be cleaned: ${reasonOf(error)}`))
      .finally(() => {
        running = null;
      });
    return running;
  }

  const first = setTimeout(() => void runOnce(), FIRST_AFTER_MS);
  const timer = setInterval(() => void runOnce(), EVERY_MS);
  first.unref();
  timer.unref();

  return {
    runOnce,
    async stop() {
      stopping.abort();
      clearTimeout(first);
      clearInterval(timer);
      await running;
    },
  };
}
