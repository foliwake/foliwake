// The writes of live whose answer never came: recovery may still bring them in (commit-unknown.ts), so whoever
// confirmed a recovery confirmed exactly these.
import type { PublisherDatabase } from './db.js';
import { PublishError } from './errors.js';

type Intents = Pick<PublisherDatabase, 'intentsInStates'>;

/** Refuses when a write of live is open that is not among `confirmed`. Undefined: nobody was asked, all may go. */
export function refuseUnconfirmed(db: Intents, confirmed: readonly string[] | undefined): void {
  if (confirmed === undefined) return;
  // Only a preview needs no yes: an intent without a channel is written to live (commit-ref.ts).
  const open = db
    .intentsInStates(['commit_pending', 'commit_unknown'])
    .filter((intent) => intent.channel !== 'preview');
  const unasked = open.filter((intent) => !confirmed.includes(intent.operation_id));
  if (unasked.length === 0) return;
  throw new PublishError(
    'RECOVERY_NOT_CONFIRMED',
    `${unasked.length} interrupted change(s) of live were not confirmed; nothing was changed.`,
  );
}
