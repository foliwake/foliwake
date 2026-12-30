// The recovery of a made-up publisher, with what the real one promises core (src/publish/recover.ts): one state lock
// around the check of what was confirmed, core's claims and the publisher's own work.
import { openDatabase } from '../../dist/publish/db.js';
import { refuseUnconfirmed } from '../../dist/publish/live-writes.js';
import { withStateLease } from '../../dist/sources/snapshots.js';

const NOTHING = { operations: [], invalidations: { processed: 0, pending: 0 } };
const now = () => new Date();

export const recoverUnderLock = (settings, { liveWrites, onConfirmed } = {}, work = async () => NOTHING) =>
  withStateLease(settings, 'recover', now, async () => {
    const db = openDatabase(settings.dbPath);
    try {
      refuseUnconfirmed(db, liveWrites);
    } finally {
      db.close();
    }
    await onConfirmed?.();
    return work();
  });
