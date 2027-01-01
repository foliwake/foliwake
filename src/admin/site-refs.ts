// `GET /api/sites/:id/refs`: where the preview and live of a site are now. Open dashboards ask it every few seconds,
// and read the whole release view again only when one of them moved: a preview made in a terminal shows up by itself.
//
// Cheap on purpose: two small reads of the bucket. An answer is kept for KEPT_MS and one read of a site is under way
// at a time, so many tabs cost what one does. The settings of the site are looked up only for such a read.
import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';

import { type Site, assertCredentials } from '../sites/config.js';
import type { Store } from '../store/types.js';
import { Coalescer, abortableStore } from './checks.js';
import { isObject } from './config-file.js';

/** How long one answer is served to every tab. */
export const KEPT_MS = 2_000;

/** The site releases; null: there is none. */
export interface Refs {
  preview: string | null;
  live: string | null;
}

async function channelRelease(store: Store, name: keyof Refs): Promise<string | null> {
  const result = await createRawReader(store).readRefRecord(name);
  if (result.status === 'missing') return null;
  if (result.status !== 'ok' || !isObject(result.value)) throw new Error(`the ref of ${name} is unreadable`);
  const { site_release: release } = result.value;
  return typeof release === 'string' ? release : null;
}

/** Null: the storage cannot be read. Nothing is known then, which is not «there is none». */
export async function readRefs(site: Site, timeoutMs: number): Promise<Refs | null> {
  try {
    assertCredentials({ file: '' }, site);
    const store = abortableStore(site.store, AbortSignal.timeout(timeoutMs), timeoutMs);
    const [preview, live] = await Promise.all([channelRelease(store, 'preview'), channelRelease(store, 'live')]);
    return { preview, live };
  } catch {
    return null;
  }
}

export class SiteRefs {
  readonly #kept = new Map<string, { at: number; refs: Refs | null }>();
  readonly #reads = new Coalescer();

  constructor(private readonly now: () => number = Date.now) {}

  /** The refs of a site, by `read` when no fresh answer is kept. */
  async of(siteId: string, read: () => Promise<Refs | null>): Promise<Refs | null> {
    const kept = this.#kept.get(siteId);
    if (kept && this.now() - kept.at < KEPT_MS) return kept.refs;
    return this.#reads.run(siteId, async () => {
      const refs = await read();
      this.#kept.set(siteId, { at: this.now(), refs });
      return refs;
    });
  }
}
