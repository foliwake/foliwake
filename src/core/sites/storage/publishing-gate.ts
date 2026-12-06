// The publishing gate of a storage move, as core applies it to every write it accepts: previews, publishes,
// rollbacks, code releases, branch previews and syncs of the site. While the owner chose to pause publishing
// for the move, they are refused at once (STORAGE_MOVE_IN_PROGRESS, retryable). While a move only switches
// (seconds), they wait for the switch to end, then go on with the site's settings as they are after it.
import { publishingHold } from '../../../operations/storage-move/publishing-hold.js';
import type { OperationKind } from '../../operations/schemas.js';
import type { CoreRuntime } from '../../runtime.js';
import { storageRefusal } from './errors.js';

/** The operations that write the site's storage or its state's view of it. */
export const GATED_KINDS: ReadonlySet<OperationKind> = new Set<OperationKind>([
  'sync',
  'unpublish',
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
  if (!GATED_KINDS.has(kind)) return;
  await passPublishingGateAt((await runtime.siteSettings(siteId)).dbPath, siteId, waitMs);
}

/** The gate on the site's state database at `dbPath` (a caller that has the site's settings already). */
export async function passPublishingGateAt(dbPath: string, siteId: string, waitMs = SWITCH_WAIT_MS): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const hold = await publishingHold(dbPath, siteId);
    if (hold === null) return;
    if (hold.reason === 'paused' || Date.now() >= deadline) throw storageRefusal('STORAGE_MOVE_IN_PROGRESS');
    await pause(WAIT_EVERY_MS);
  }
}
