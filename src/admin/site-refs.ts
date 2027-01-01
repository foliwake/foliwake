// `GET /api/sites/:id/refs`: where the preview and live of a site are now, and the selected snapshots of its sources.
// An open dashboard asks it every few seconds, and reads the whole release view again only when one of them moved: a
// preview made in a terminal shows up by itself.
//
// Cheap on purpose: two small reads of the bucket and a small file per source, nothing of an upstream. The answer is
// kept for KEPT_MS and one read of a site is in flight at a time, so many tabs cost what one does.
import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';

import { type Site, assertCredentials } from '../sites/config.js';
import { isWorkingFolder, readSelection } from '../sources/snapshots.js';
import type { Store } from '../store/types.js';
import { Coalescer, abortableStore } from './checks.js';
import { isObject } from './config-file.js';

/** How long one answer is served to every tab. */
export const KEPT_MS = 2_000;

export interface Refs {
  preview: string | null;
  live: string | null;
  /** Selected snapshot per snapshot-mode source. */
  selected: Record<string, string>;
}

/** `refs` is null when the storage could not be read: nothing is known then, which is not «nothing is there». */
export interface SiteRefsAnswer {
  refs: Refs | null;
}

type Channel = 'preview' | 'live';
export type ReadRefs = (site: Site, timeoutMs: number) => Promise<Refs>;

async function channelRelease(store: Store, name: Channel): Promise<string | null> {
  const result = await createRawReader(store).readRefRecord(name);
  if (result.status === 'missing') return null;
  if (result.status !== 'ok' || !isObject(result.value)) throw new Error(`the ref of ${name} is unreadable`);
  const { site_release: release } = result.value;
  return typeof release === 'string' ? release : null;
}

async function selectedSnapshots(site: Site): Promise<Record<string, string>> {
  const selected: Record<string, string> = {};
  for (const source of site.sources) {
    if (isWorkingFolder(source)) continue;
    const selection = await readSelection(site, source.id);
    if (selection) selected[source.id] = selection.snapshot;
  }
  return selected;
}

async function readRefs(site: Site, timeoutMs: number): Promise<Refs> {
  assertCredentials({ file: '' }, site);
  const store = abortableStore(site.store, AbortSignal.timeout(timeoutMs), timeoutMs);
  const [preview, live, selected] = await Promise.all([
    channelRelease(store, 'preview'),
    channelRelease(store, 'live'),
    selectedSnapshots(site),
  ]);
  return { preview, live, selected };
}

export class SiteRefs {
  readonly #kept = new Map<string, { until: number; answer: SiteRefsAnswer }>();
  readonly #coalescer = new Coalescer();
  readonly #read: ReadRefs;
  readonly #now: () => number;

  constructor({ read = readRefs, now = Date.now }: { read?: ReadRefs; now?: () => number } = {}) {
    this.#read = read;
    this.#now = now;
  }

  async run(site: Site, timeoutMs: number): Promise<SiteRefsAnswer> {
    // The storage is part of the key: a site that moved is never answered from its old place.
    const key = `${site.id}\0${site.storageTarget}\0${site.sources.map((source) => source.id).join(',')}`;
    const kept = this.#kept.get(key);
    if (kept && this.#now() < kept.until) return kept.answer;
    return this.#coalescer.run(key, async () => {
      const refs = await this.#read(site, timeoutMs).catch(() => null);
      const answer: SiteRefsAnswer = { refs };
      this.#kept.set(key, { until: this.#now() + KEPT_MS, answer });
      return answer;
    });
  }
}
