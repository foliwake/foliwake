// The publishing gate of a storage move, as core applies it to the work it accepts. While the owner chose
// to pause publishing for the move, previews, publishes, rollbacks, code releases and branch previews are
// refused at once (STORAGE_MOVE_IN_PROGRESS, retryable); a sync only reads the storage and goes on. While a
// move switches the site over (seconds), all of them, syncs too, wait for the switch to end, then go on with
// the site's settings as they are after it.
import { publishingHold } from '../../../operations/storage-move/publishing-hold.js';
import type { OperationKind } from '../../operations/schemas.js';
import type { CoreRuntime } from '../../runtime.js';
import { storageRefusal } from './errors.js';

/** The operations that write the site's storage: refused while publishing is paused. */
export const GATED_KINDS: ReadonlySet<OperationKind> = new Set<OperationKind>([
  'unpublish',
  'withdraw',
  'unpreview',
  'rollback',
  'preview',
  'publish',
  'code.prepare',
  'code.release',
  'code.rollback',
  'code.deploy',
  'branches.update',
  'branches.remove',
  'branches.bootstrap',
]);

/** The operations that wait for a switch: the writes, and a sync (the switch waits for no new one). */
const WAIT_KINDS: ReadonlySet<OperationKind> = new Set<OperationKind>([...GATED_KINDS, 'sync']);

/** How long a write waits for a switch before it is refused (a switch takes seconds). */
export const SWITCH_WAIT_MS = 90_000;
const WAIT_EVERY_MS = 250;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Passes when no move holds the site's publishing; waits out a switch; refuses during a paused move. */
export async function passPublishingGate(
  runtime: CoreRuntime,
  siteId: string,
  kind: OperationKind,
  waitMs = SWITCH_WAIT_MS,
): Promise<void> {
  if (!WAIT_KINDS.has(kind)) return;
  await passPublishingGateAt((await runtime.siteSettings(siteId)).dbPath, siteId, waitMs, GATED_KINDS.has(kind));
}

/**
 * The gate on the site's state database at `dbPath` (for a caller that has the site's settings already):
 * `writes` (a write, not a sync) is refused while publishing is paused.
 */
export async function passPublishingGateAt(dbPath: string, siteId: string, waitMs = SWITCH_WAIT_MS, writes = true) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const hold = await publishingHold(dbPath, siteId);
    if (hold === null) return;
    if (hold.paused && writes) throw storageRefusal('STORAGE_MOVE_IN_PROGRESS');
    if (!hold.switching) return;
    if (Date.now() >= deadline) throw storageRefusal('STORAGE_MOVE_IN_PROGRESS');
    await pause(WAIT_EVERY_MS);
  }
}
