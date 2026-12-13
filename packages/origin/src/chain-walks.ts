// Walks of a committed chain of site releases, from its reference back to the first release already known
// (contract §2.1). What a walk proves is up to its caller (eligibility.ts).
import type { SiteRefRecord, SiteReleaseId, SiteReleaseRecord } from '@foliwake/versioned-repository/foliwake-records';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { type Layout, RELEASE_ID_PATTERN, readRef, readSiteRelease } from './release-reads.js';

export function assertReleaseId(id: string): void {
  if (!RELEASE_ID_PATTERN.test(id)) throw new Unavailable(`invalid site release id ${id}`);
}

/**
 * The releases from a chain's reference back to the first already-known one, newest first. Every release
 * on that path is committed (contract §3.3 parent rule). `readSiteRef`: the reference as this request read
 * it, if it did.
 */
async function* releasesOfChain(
  state: HandlerState,
  chain: Layout,
  known: Set<string>,
  readSiteRef?: SiteRefRecord | null,
): AsyncGenerator<{ id: SiteReleaseId; siteRelease: SiteReleaseRecord }> {
  const siteRef = readSiteRef === undefined ? await readRef(state, chain) : readSiteRef;
  if (!siteRef) return;
  const maxReleases = state.limits?.maxHistoryReleases ?? Infinity;
  const visited = new Set<string>();
  let id: SiteReleaseId | null = siteRef.site_release;
  while (id && !known.has(id)) {
    assertReleaseId(id);
    if (visited.has(id)) throw new Unavailable(`the history of ${chain.ref} has a cycle at ${id}`);
    if (visited.size >= maxReleases) {
      state.log(
        `[origin] history walk of ${chain.ref} stopped at ${maxReleases} releases: older assets answer 404 here`,
      );
      return;
    }
    visited.add(id);
    const siteRelease: SiteReleaseRecord = await readSiteRelease(state, id, chain);
    yield { id, siteRelease };
    id = siteRelease.parent;
  }
}

/** Tasks run at most `limit` at once. The first failure stops new ones and is thrown by `add` or `rethrow`. */
function boundedTasks(limit: number) {
  const running = new Set<Promise<void>>();
  let failure: { error: unknown } | null = null;
  const throwIfFailed = (): void => {
    if (failure) throw failure.error;
  };
  return {
    async add(task: () => Promise<void>): Promise<void> {
      while (running.size >= limit) await Promise.race(running);
      throwIfFailed();
      const run: Promise<void> = task()
        .catch((error: unknown) => {
          failure ??= { error };
        })
        .finally(() => running.delete(run));
      running.add(run);
    },
    /** Waits for what is running; it never throws, so a walk that failed still leaves nothing behind. */
    async idle(): Promise<void> {
      await Promise.all(running);
    },
    rethrow: throwIfFailed,
  };
}

// While the chain is followed one site release at a time, the records each release names are read beside
// it, this many at once: a cold walk costs about one store round trip per release, not one per record.
const RELEASES_LEARNED_AT_ONCE = 8;

// Nothing is recorded as walked (`known`) unless the whole segment was readable, so a failed walk is walked
// again. What `onRelease` proved before the failure stays proved: every release it was given is committed.
export async function walkChain(
  state: HandlerState,
  chain: Layout,
  known: Set<string>,
  onRelease: (siteRelease: SiteReleaseRecord) => Promise<void>,
  siteRef?: SiteRefRecord | null,
): Promise<void> {
  const discovered: SiteReleaseId[] = [];
  const learning = boundedTasks(RELEASES_LEARNED_AT_ONCE);
  try {
    for await (const { id, siteRelease } of releasesOfChain(state, chain, known, siteRef)) {
      discovered.push(id);
      await learning.add(() => onRelease(siteRelease));
    }
  } finally {
    await learning.idle();
  }
  learning.rethrow();
  for (const id of discovered) known.add(id);
}

// With limits: one release in memory at a time, stopping as soon as `isProved` answers true. A stopped
// walk records nothing as known, because what is older than where it stopped has not been looked at.
export async function walkChainUntil(
  state: HandlerState,
  chain: Layout,
  known: Set<string>,
  isProved: (siteRelease: SiteReleaseRecord) => boolean | Promise<boolean>,
): Promise<void> {
  const walked: SiteReleaseId[] = [];
  for await (const { id, siteRelease } of releasesOfChain(state, chain, known)) {
    if (await isProved(siteRelease)) return;
    walked.push(id);
  }
  for (const id of walked) known.add(id);
}
