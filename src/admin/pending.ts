// `GET /api/sites/:id/pending` (Pages screen, card 1 of the path strip; design 2026-11-13 §6, §8.1):
// the edits waiting in each enabled source of the site that the selected snapshot does not have,
// plus `refs` — the preview and live releases and the selected snapshots — so the screen re-reads
// the full release view only when one of them moved.
//
// Read-only (src/sources/pending.ts): no attempt, no state-database write, no snapshot. Coalesced
// and cached per site in this process: one check of a site in flight; its answer is served to
// every tab for CACHE_MS (a "Check now" asks again once the answer is older than FORCE_AFTER_MS);
// a rate-limited source keeps its answer until its retryAfter. Nothing of it is stored on disk:
// editor names live in memory for CACHE_MS at most and are never logged.
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createRawReader } from '@foliwake/versioned-repository/foliwake-records';
import type { Env } from '@foliwake/release-formats/brand';
import { type SourceInputs, readSourceInputs } from '../operations/source-inputs.js';
import { messageText } from './message-text.js';
import { type Site, assertCredentials } from '../sites/config.js';
import { type PendingOptions, type SourcePending, sourcePending } from '../sources/pending.js';
import type { PluginRegistry } from '../sources/registry.js';
import { Coalescer, abortableStore } from './checks.js';
import { isObject } from './config-file.js';

/** How long one answer is served to every tab (design §8.1: 20–30 s). */
export const CACHE_MS = 25_000;
/** A "Check now" asks the sources again only when the answer is at least this old. */
export const FORCE_AFTER_MS = 5_000;

export interface PendingRefs {
  /** The preview's site release (null: no preview, or the store could not be read: see `refsError`). */
  preview: string | null;
  live: string | null;
  /** Selected snapshot per snapshot-mode source. */
  selected: Record<string, string>;
}

export interface SitePending {
  site: string;
  checkedAt: string;
  sources: SourcePending[];
  refs: PendingRefs;
  /** Why the refs could not be read (null: read). */
  refsError: string | null;
}

async function readRefs(site: Site, timeoutMs: number): Promise<{ refs: PendingRefs; error: string | null }> {
  const inputs: SourceInputs = await readSourceInputs(site).catch(() => ({}) as SourceInputs);
  const selected = Object.fromEntries(Object.entries(inputs).map(([id, input]) => [id, input.snapshot]));
  if (site.missingCredentials.length) return { refs: { preview: null, live: null, selected }, error: 'storage credentials are not set on the server' };
  try {
    assertCredentials({ file: '' }, site);
    const signal = AbortSignal.timeout(timeoutMs);
    const reader = createRawReader(abortableStore(site.store, signal, timeoutMs));
    const ref = async (name: 'preview' | 'live'): Promise<string | null> => {
      const result = await reader.readRefRecord(name);
      return result.status === 'ok' && isObject(result.value) && typeof result.value.site_release === 'string' ? result.value.site_release : null;
    };
    return { refs: { preview: await ref('preview'), live: await ref('live'), selected }, error: null };
  } catch (error) {
    const problem = messageText(error instanceof Error ? error.message : String(error), site);
    return { refs: { preview: null, live: null, selected }, error: problem };
  }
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
      const { refs, error } = await readRefs(site, options.timeoutMs);
      const answer: SitePending = {
        site: site.id,
        checkedAt: new Date(started).toISOString(),
        sources: sources.map((s) => ({ ...s, reason: s.reason === null ? null : messageText(s.reason, site) })),
        refs,
        refsError: error,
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
