// Delivery facts: ONE
// interpretation of what a publication's outcome proves about live and its cache refresh, used by
// the CLI, the Drupal integration worker, the dashboard server (jobs, release view) and the
// dashboard UI. Words for people stay with each of them; this module only decides facts.
//
// Evidence rule: only authoritative durable evidence (this operation's own outcome or durable
// record, or a durable state of the whole site that rules out any pending refresh) proves a
// refresh complete. Elapsed time, the end of a bounded wait, another operation completing, or a
// missing or unreadable record never do: such cases stay pending or unknown.
//
// Pure and without imports: the dashboard UI bundles this file as it is (test/operations/delivery.test.js checks it).

/** What a publication's result proves about live and its cache refresh. */
export type DeliveryFact =
  /** Nothing changed: no-op, refused, or failed before the commit. */
  | 'not_committed'
  /** The commit outcome is not known (lost response); the publisher's recovery decides. */
  | 'commit_unknown'
  /** Committed; the final cache refresh is not acknowledged yet (visitors may briefly see the previous version). */
  | 'refresh_pending'
  /** Committed; the final cache refresh was acknowledged. */
  | 'refresh_acknowledged'
  /** Committed with no cache configured: nothing to refresh. */
  | 'not_required';

/** The facts of a committed change (live changed). */
export const isCommitted = (fact: DeliveryFact): boolean => fact === 'refresh_pending' || fact === 'refresh_acknowledged' || fact === 'not_required';

/** The publisher's result as soon as it returns, before any wait for the cache refresh. */
export function committedFact(result: { state: string; invalidation?: string | null }): DeliveryFact {
  if (result.state === 'commit_unknown') return 'commit_unknown';
  if (result.state !== 'committed' && result.state !== 'done') return 'not_committed';
  if (result.invalidation === 'not_required') return 'not_required';
  return result.state === 'done' ? 'refresh_acknowledged' : 'refresh_pending';
}

/**
 * After the bounded wait for the operation's OWN refresh (`refresh`: its outcome, null when it was
 * not awaited). Only an acknowledged refresh of this operation upgrades a pending one; a wait that
 * ended without it leaves the refresh pending.
 */
export function settledFact(result: { state: string; invalidation?: string | null }, refresh: { state: string } | null | undefined): DeliveryFact {
  const fact = committedFact(result);
  if (fact === 'refresh_pending' && refresh?.state === 'done') return 'refresh_acknowledged';
  return fact;
}

/** The durable delivery state of a committed operation (the publisher's state database). */
export type DurableDeliveryState = 'pending' | 'complete' | 'not_required' | 'unknown';

/**
 * From the publisher's durable records: the operation's row (`state`, and its intent's
 * `invalidation` state) and the number of its refresh rows still pending. No row: `unknown` (another
 * installation, a restored database) — never presented as delivered.
 */
export function durableDeliveryState(operation: { state: string; invalidation: string | null } | null, pendingRows: number): DurableDeliveryState {
  if (!operation) return 'unknown';
  if (pendingRows > 0 || operation.state === 'invalidation_pending' || operation.state === 'committed') return 'pending';
  if (operation.state === 'done') return operation.invalidation === 'not_required' ? 'not_required' : 'complete';
  return 'unknown';
}

/**
 * Whether the durable state of live proves that an earlier publication's pending refresh is complete.
 * - Same commit (its release and generation are live's) and the durable state is `complete`.
 * - Live moved on to a newer generation, its durable state is `complete` or `not_required`, AND no
 *   refresh of any operation of the site is pending (`pendingAll === 0`): site-wide evidence, not
 *   "a later publication completed".
 * Otherwise null: no proof; the caller leaves the refresh pending. Never the reverse direction.
 */
export function provenRefreshComplete(own: { siteRelease: string | null; generation: number | null }, live: { release: string; generation: number; delivery: { state: DurableDeliveryState; pendingAll: number } }): { supersededBy: number | null } | null {
  const sameCommit = own.siteRelease !== null && live.release === own.siteRelease && own.generation !== null && live.generation === own.generation;
  if (sameCommit) return live.delivery.state === 'complete' ? { supersededBy: null } : null;
  const movedOn = own.generation !== null && live.generation > own.generation;
  if (movedOn && (live.delivery.state === 'complete' || live.delivery.state === 'not_required') && live.delivery.pendingAll === 0) return { supersededBy: live.generation };
  return null;
}
