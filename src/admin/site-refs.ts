// `GET /api/sites/:id/refs`: where the preview and live of a site are now, and the selected snapshots of its sources.
// An open dashboard asks it every few seconds, and reads the whole release view again only when one of them is not
// what it shows: a preview made in a terminal shows up by itself.
//
// Cheap on purpose, for many tabs on many sites: two small reads of the bucket and a small file per source, nothing of
// an upstream. An answer is kept for KEPT_MS and one read of a site is under way at a time, so many tabs of a site cost
// what one does. The settings of the sites, which cost the check of the whole configuration, are read for all sites at
// once and kept for SETTINGS_MS; a site that they do not have yet is looked for again.
import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';

import { type Site, assertCredentials } from '../sites/config.js';
import { isWorkingFolder, readSelection } from '../sources/snapshots.js';
import type { Store } from '../store/types.js';
import { Coalescer, abortableStore } from './checks.js';
import { isObject } from './config-file.js';
import { ApiError } from './errors.js';

/** How long one answer is served to every tab. */
export const KEPT_MS = 2_000;
/** How long the settings of the sites are used: another storage of a site is noticed after so long. */
export const SETTINGS_MS = 30_000;

export interface SiteRefsAnswer {
  /** Null when the storage could not be read: nothing is known then, which is not «nothing is there». */
  refs: { preview: string | null; live: string | null } | null;
  /** Selected snapshot per snapshot-mode source. */
  selected: Record<string, string>;
}

type Channel = 'preview' | 'live';
type Refs = SiteRefsAnswer['refs'];

/** What an answer is made from; tests give their own. */
export interface RefsFrom {
  /** The sites of the configuration that load without problems. */
  sites: () => Promise<readonly Site[]>;
  timeoutMs: number;
  refs?: (site: Site, timeoutMs: number) => Promise<Refs>;
  now?: () => number;
}

async function channelRelease(store: Store, name: Channel): Promise<string | null> {
  const result = await createRawReader(store).readRefRecord(name);
  if (result.status === 'missing') return null;
  if (result.status !== 'ok' || !isObject(result.value)) throw new Error(`the ref of ${name} is unreadable`);
  const { site_release: release } = result.value;
  return typeof release === 'string' ? release : null;
}

async function readRefs(site: Site, timeoutMs: number): Promise<Refs> {
  assertCredentials({ file: '' }, site);
  const store = abortableStore(site.store, AbortSignal.timeout(timeoutMs), timeoutMs);
  const [preview, live] = await Promise.all([channelRelease(store, 'preview'), channelRelease(store, 'live')]);
  return { preview, live };
}

async function selectedSnapshots(site: Site): Promise<Record<string, string>> {
  const selected: Record<string, string> = {};
  for (const source of site.sources) {
    if (isWorkingFolder(source)) continue;
    const selection = await readSelection(site, source.id).catch(() => null);
    if (selection) selected[source.id] = selection.snapshot;
  }
  return selected;
}

/** Values for a while, each by its name. Those who ask meanwhile share one read; a read that fails is not kept. */
export class KeptFor<T> {
  readonly #kept = new Map<string, { at: number; value: T }>();
  readonly #reads = new Coalescer();

  constructor(
    private readonly keptMs: number,
    private readonly now: () => number,
  ) {}

  /** `maxAge`: an older value is read again. */
  get(key: string, read: () => Promise<T>, maxAge = this.keptMs): Promise<T> {
    const kept = this.#kept.get(key);
    if (kept && this.now() - kept.at < maxAge) return Promise.resolve(kept.value);
    return this.#reads.run(key, async () => {
      const value = await read();
      this.#dropOld();
      this.#kept.set(key, { at: this.now(), value });
      return value;
    });
  }

  /** How many are kept: those that nobody asks for any more go with the next read. */
  get size(): number {
    return this.#kept.size;
  }

  #dropOld(): void {
    for (const [key, { at }] of this.#kept) if (this.now() - at >= this.keptMs) this.#kept.delete(key);
  }
}

export class SiteRefs {
  readonly #from: Required<RefsFrom>;
  readonly #answers: KeptFor<SiteRefsAnswer>;
  readonly #sites: KeptFor<readonly Site[]>;

  constructor({ refs = readRefs, now = Date.now, ...from }: RefsFrom) {
    this.#from = { refs, now, ...from };
    this.#answers = new KeptFor(KEPT_MS, now);
    this.#sites = new KeptFor(SETTINGS_MS, now);
  }

  run(siteId: string): Promise<SiteRefsAnswer> {
    return this.#answers.get(siteId, async () => {
      const site = await this.#siteOf(siteId);
      const [refs, selected] = await Promise.all([
        this.#from.refs(site, this.#from.timeoutMs).catch(() => null),
        selectedSnapshots(site),
      ]);
      return { refs, selected };
    });
  }

  async #siteOf(siteId: string): Promise<Site> {
    const find = async (maxAge: number) => {
      const sites = await this.#sites.get('all', this.#from.sites, maxAge);
      return sites.find(({ id }) => id === siteId);
    };
    const site = (await find(SETTINGS_MS)) ?? (await find(KEPT_MS));
    if (!site) throw new ApiError(404, 'SITE_UNKNOWN', `There is no usable site "${siteId}" in this configuration.`);
    return site;
  }
}
