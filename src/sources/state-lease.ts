// The state lease of a site's sources: selections, identities and cleanings run under it, one at a time.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { createStateLock } from '../shared/state-lock.js';
import type { SourceSite } from './snapshot-records.js';
import { setBusyTimeout } from './state-db.js';

/** Opens the state database and runs `fn` under the state lease. */
export async function withStateLease<T>(
  site: Pick<SourceSite, 'dbPath' | 'lockWaitMs'>,
  command: string,
  now: () => Date,
  fn: (db: DatabaseSync) => Promise<T>,
): Promise<T> {
  await mkdir(path.dirname(site.dbPath), { recursive: true });
  // Loaded here, like the publisher: importing node:sqlite warns on Node 22.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(site.dbPath);
  try {
    setBusyTimeout(db);
    const lock = createStateLock(db, { waitMs: site.lockWaitMs ?? 60000, label: 'sources', now });
    return await lock.run(command, () => fn(db)).finally(() => lock.dispose());
  } finally {
    db.close();
  }
}
