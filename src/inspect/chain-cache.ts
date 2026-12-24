// The bounded cache of the committed live chain, for the inspector's walk (walk-chain.ts). Chain membership is
// append-only and site-release records are immutable, so a release proven once stays proven.
//
// Three parts, each bounded:
// - the head segment: a contiguous run of proven releases from the newest known head downward (newest first);
// - a detached run: the previous segment, kept while a walk from a newer head has not reached it yet;
// - the deep frontier: proven releases below the segment, reached by stepping back, evicted by LRU.
// Every cached release keeps two links: its parent (from its record) and its child, the newer release it was proven
// from ('unknown' when it was restored by a forward step after an eviction). Eviction drops a release, never the
// links its neighbours hold, so a cached release still names an evicted child or parent.
import type { SiteReleaseRecord } from '../publish/records.js';

export type ChildLink = string | null | 'unknown';

/** One proven release. `child` null: it was the head when it was proven. */
export interface ChainLink {
  id: string;
  record: SiteReleaseRecord;
  child: ChildLink;
}

export interface ChainCapacity {
  segment: number;
  frontier: number;
}

/** Production capacities: about 200 bytes per release. */
export const CHAIN_CAPACITY: Readonly<ChainCapacity> = Object.freeze({ segment: 10_000, frontier: 1000 });

/** Where the walk last found the chain broken, and why. */
export interface ChainBreak {
  at: string;
  problem: string;
}

export class ChainCache {
  readonly capacity: Readonly<ChainCapacity>;
  /** The head the segment starts from (null: none walked yet). */
  head: string | null = null;
  /** Below the segment's last release, the chain could not be read. */
  broken: ChainBreak | null = null;
  #segment: string[] = [];
  #detached: string[] = [];
  readonly #frontier = new Map<string, true>();
  readonly #links = new Map<string, ChainLink>();
  /** A release's ID → the cached release whose parent it is. */
  readonly #byParent = new Map<string, string>();
  /** A release's ID → the cached release whose child it is. */
  readonly #byChild = new Map<string, string>();

  constructor(capacity: ChainCapacity = CHAIN_CAPACITY) {
    this.capacity = Object.freeze({ ...capacity });
  }

  get segment(): readonly string[] {
    return this.#segment;
  }

  get detached(): readonly string[] {
    return this.#detached;
  }

  get size(): number {
    return this.#links.size;
  }

  has(id: string): boolean {
    return this.#links.has(id);
  }

  /** A cached release; a frontier release becomes the most recently used. */
  get(id: string): ChainLink | undefined {
    const link = this.#links.get(id);
    if (link && this.#frontier.delete(id)) this.#frontier.set(id, true);
    return link;
  }

  /** The cached release whose parent `id` is. */
  childOf(id: string): ChainLink | undefined {
    const child = this.#byParent.get(id);
    return child === undefined ? undefined : this.#links.get(child);
  }

  /** The cached release whose child link names `id`. */
  parentLinking(id: string): ChainLink | undefined {
    const parent = this.#byChild.get(id);
    return parent === undefined ? undefined : this.#links.get(parent);
  }

  /** The segment's last (oldest) release. */
  get bottom(): ChainLink | undefined {
    const last = this.#segment[this.#segment.length - 1];
    return last === undefined ? undefined : this.#links.get(last);
  }

  segmentHasRoom(): boolean {
    return this.#segment.length < this.capacity.segment;
  }

  /** Index of `id` in the detached run (-1: not there). */
  detachedIndex(id: string): number {
    return this.#detached.indexOf(id);
  }

  /** Index of `id` in the segment (-1: not there). */
  segmentIndex(id: string): number {
    return this.#segment.indexOf(id);
  }

  /**
   * Remembers a proven release (in no part yet) and mends the link below it: its parent, when cached with no
   * child or an unknown one (a former head, a restored release), gets it as its child.
   */
  remember(link: ChainLink): void {
    const parent = link.record.parent;
    this.#links.set(link.id, link);
    if (parent) this.#byParent.set(parent, link.id);
    if (typeof link.child === 'string' && link.child !== 'unknown') this.#byChild.set(link.child, link.id);
    const below = parent ? this.#links.get(parent) : undefined;
    if (below && below.child !== link.id && (below.child === 'unknown' || below.child === null)) {
      this.#setChild(below, link.id);
    }
  }

  #setChild(link: ChainLink, child: string): void {
    link.child = child;
    this.#byChild.set(child, link.id);
  }

  /** Sets the segment, newest first. What does not fit moves to the frontier, nearest the segment last. */
  setSegment(ids: string[]): void {
    for (const id of ids) this.#frontier.delete(id);
    this.#segment = ids.slice(0, this.capacity.segment);
    this.toFrontier(ids.slice(this.capacity.segment));
  }

  /** Appends `id` (already remembered) below the segment's last release. */
  appendToSegment(id: string): void {
    this.#frontier.delete(id);
    this.#segment.push(id);
  }

  /** The current segment becomes the detached run; a detached run that was there moves to the frontier. */
  detachSegment(): void {
    this.toFrontier(this.#detached);
    this.#detached = this.#segment;
    this.#segment = [];
  }

  /** Joins the detached run from `index` below the segment, as far as the segment has room. */
  joinDetached(index: number): void {
    const run = this.#detached.slice(index);
    this.#detached = [];
    this.setSegment([...this.#segment, ...run]);
  }

  /** Releases (newest first) put into the frontier, deepest first, so the shallowest is the most recently used. */
  toFrontier(ids: readonly string[]): void {
    for (const id of [...ids].reverse()) this.addToFrontier(id);
  }

  addToFrontier(id: string): void {
    if (!this.#links.has(id)) return;
    this.#frontier.delete(id);
    this.#frontier.set(id, true);
    while (this.#frontier.size > this.capacity.frontier) this.#evict(this.#frontier.keys().next().value as string);
  }

  #evict(id: string): void {
    this.#frontier.delete(id);
    const link = this.#links.get(id);
    this.#links.delete(id);
    if (!link) return;
    const parent = link.record.parent;
    if (parent && this.#byParent.get(parent) === id) this.#byParent.delete(parent);
    if (typeof link.child === 'string' && this.#byChild.get(link.child) === id) this.#byChild.delete(link.child);
  }
}

/** One cache per site in the process, dropped when the site's storage identity changes (a reset, a move). */
export class ChainCaches {
  readonly #caches = new Map<string, { identity: string; cache: ChainCache }>();

  constructor(private readonly capacity: ChainCapacity = CHAIN_CAPACITY) {}

  cacheFor(site: string, identity: string): ChainCache {
    const known = this.#caches.get(site);
    if (known && known.identity === identity) return known.cache;
    const cache = new ChainCache(this.capacity);
    this.#caches.set(site, { identity, cache });
    return cache;
  }
}
