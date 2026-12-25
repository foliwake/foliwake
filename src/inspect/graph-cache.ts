// Finished answers, kept for a moment: pressing "Show" twice, or two admins looking at one page, does not read the
// storage twice. An answer is found by everything it depends on: the site's storage identity, the channel, the
// release, both heads, the open operations, the pages as they were asked for, the limits and the comparison. The
// request that finds one has still read the binding, the refs and the operations itself. Answers are kept whole, as
// they were read; what a request may see of one is decided when it leaves (public-answer.ts).
import type { StorageGraph } from './graph-json.js';
import type { InspectClock } from './clock.js';

export interface GraphCacheOptions {
  clock: InspectClock;
  ttlMs?: number;
  entries?: number;
  bytes?: number;
}

interface Kept {
  answer: StorageGraph;
  bytes: number;
  until: number;
}

const MIB = 1024 * 1024;

export class GraphCache {
  readonly #kept = new Map<string, Kept>();
  readonly #options: Required<GraphCacheOptions>;
  #bytes = 0;

  constructor(options: GraphCacheOptions) {
    this.#options = { ttlMs: 30_000, entries: 32, bytes: 8 * MIB, ...options };
  }

  get size(): number {
    return this.#kept.size;
  }

  get(key: string): StorageGraph | null {
    const kept = this.#kept.get(key);
    if (kept === undefined) return null;
    if (kept.until > this.#options.clock.now()) return kept.answer;
    this.#drop(key, kept);
    return null;
  }

  set(key: string, answer: StorageGraph): void {
    const { clock, ttlMs, entries, bytes: limit } = this.#options;
    const bytes = Buffer.byteLength(JSON.stringify(answer));
    if (bytes > limit) return;
    const before = this.#kept.get(key);
    if (before !== undefined) this.#drop(key, before);
    this.#kept.set(key, { answer, bytes, until: clock.now() + ttlMs });
    this.#bytes += bytes;
    for (const [oldest, kept] of this.#kept) {
      if (this.#kept.size <= entries && this.#bytes <= limit) return;
      this.#drop(oldest, kept);
    }
  }

  #drop(key: string, kept: Kept): void {
    this.#kept.delete(key);
    this.#bytes -= kept.bytes;
  }
}

/**
 * Whether an answer may be given again: the build ended by itself, and everything it met could be used (`usable`: the
 * request's budget knows, whichever part met it). A limit that ended a section is the same next time, so it may; a
 * version before that did not answer in time may answer next time.
 */
export function isCacheable(answer: StorageGraph, usable: boolean): boolean {
  const { graph, diff } = answer.coverage;
  const withoutBefore = diff.state === 'unavailable' && answer.diff?.base !== null;
  return usable && !withoutBefore && graph.state !== 'incomplete';
}
