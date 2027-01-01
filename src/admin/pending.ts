// `GET /api/sites/:id/pending` (Pages screen, card 1 of the path strip; design 2026-11-13 §6, §8.1):
// the edits waiting in each enabled source of the site that the selected snapshot does not have. Where the
// preview and live are is asked apart, and more often (site-refs.ts).
//
// Read-only (src/sources/pending.ts): no attempt, no state-database write, no snapshot. Coalesced
// and cached per site in this process: one check of a site in flight; its answer is served to
// every tab for CACHE_MS (a "Check now" asks again once the answer is older than FORCE_AFTER_MS);
// a rate-limited source keeps its answer until its retryAfter. Nothing of it is stored on disk:
// editor names live in memory for CACHE_MS at most and are never logged.
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Env } from '@foliwake/release-formats/brand';
import { messageText } from './message-text.js';
import type { Site } from '../sites/config.js';
import { type PendingOptions, type SourcePending, sourcePending } from '../sources/pending.js';
import type { PluginRegistry } from '../sources/registry.js';
import { Coalescer } from './checks.js';

/** How long one answer is served to every tab (design §8.1: 20–30 s). */
export const CACHE_MS = 25_000;
/** A "Check now" asks the sources again only when the answer is at least this old. */
export const FORCE_AFTER_MS = 5_000;

export interface SitePending {
  site: string;
  checkedAt: string;
  sources: SourcePending[];
}

export interface PendingCheckOptions {
  registry: PluginRegistry;
  env: Env;
  timeoutMs: number;
  /** "Check now": ask the sources again unless the cached answer is younger than FORCE_AFTER_MS. */
  force?: boolean;
}

export class PendingChecks {
  readonly #cache = new Map<string, { at: number; until: number; answer: SitePending }>();
  readonly #coalescer = new Coalescer();
  readonly #scratch: string;
  readonly #now: () => number;
  readonly #check: (site: Site, sourceId: string, options: PendingOptions) => Promise<SourcePending>;

  constructor({ scratchDir = path.join(tmpdir(), `foliwake-admin-pending-${process.getuid?.() ?? 'user'}`), now = Date.now, check = sourcePending }: { scratchDir?: string; now?: () => number; check?: (site: Site, sourceId: string, options: PendingOptions) => Promise<SourcePending> } = {}) {
    this.#scratch = scratchDir;
    this.#now = now;
    this.#check = check;
  }

  async run(site: Site, options: PendingCheckOptions): Promise<SitePending> {
    // The configuration is part of the key: a changed source is never answered from an old check.
    const key = `${site.id}\0${site.sources.map((s) => `${s.id}:${s.configDigest}:${s.enabled}`).join(',')}`;
    const cached = this.#cache.get(key);
    const now = this.#now();
    if (cached && now < cached.until && !(options.force && now - cached.at >= FORCE_AFTER_MS && now >= this.#rateLimitedUntil(cached))) return cached.answer;
    return this.#coalescer.run(key, async () => {
      const started = this.#now();
      const sources = await Promise.all(
        site.sources.map((source) =>
          this.#check(site, source.id, { registry: options.registry, env: options.env, timeoutMs: options.timeoutMs, cancelGraceMs: 2_000, scratchDir: this.#scratch }).catch(
            (error: unknown): SourcePending => ({
              source: source.id,
              status: 'unavailable',
              code: 'PENDING_CHECK_FAILED',
              reason: messageText(error instanceof Error ? error.message : String(error), site),
              checkedAt: new Date(started).toISOString(),
              retryAfterMs: null,
              counts: { changed: 0, new: 0, removed: 0, unknown: 0 },
              changes: [],
            }),
          ),
        ),
      );
      const answer: SitePending = {
        site: site.id,
        checkedAt: new Date(started).toISOString(),
        sources: sources.map((s) => ({ ...s, reason: s.reason === null ? null : messageText(s.reason, site) })),
      };
      const retry = Math.max(0, ...sources.map((s) => s.retryAfterMs ?? 0));
      const done = this.#now();
      this.#cache.set(key, { at: done, until: done + Math.max(CACHE_MS, retry), answer });
      return answer;
    });
  }

  #rateLimitedUntil(entry: { at: number; answer: SitePending }): number {
    return entry.at + Math.max(0, ...entry.answer.sources.map((s) => s.retryAfterMs ?? 0));
  }
}
