// Conditional updates: two writers race to move a pointer; exactly one wins, the other re-reads
// and retries. Then an uncertain write (a lost response) is resolved by reading the key.
//
//   node examples/conditional-update.mjs
//
// Runs against a filesystem store in a fresh temporary directory, which it deletes at the end.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StoreError } from '@foliwake/versioned-repository/store';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

const temp = mkdtempSync(path.join(os.tmpdir(), 'versioned-repository-example-'));
try {
  const root = path.join(temp, 'store');
  // Two independent clients (two SQLite connections) over the same store.
  const alice = createFilesystemStore({ root });
  const bob = createFilesystemStore({ root });

  const json = (value) => Buffer.from(JSON.stringify(value));
  const first = await alice.putCreateOnly('refs/draft.json', json({ version: 1 }), 'application/json');
  console.log(`created refs/draft.json → ${first.status}`);

  // Both read the same token and both try to move the pointer.
  const seenByAlice = await alice.get('refs/draft.json');
  const seenByBob = await bob.get('refs/draft.json');
  const aliceResult = await alice.putIfMatch('refs/draft.json', json({ version: 2, by: 'alice' }), seenByAlice.token);
  const bobResult = await bob.putIfMatch('refs/draft.json', json({ version: 2, by: 'bob' }), seenByBob.token);
  console.log(`alice putIfMatch → ${aliceResult.status}`);
  console.log(`bob putIfMatch with the same token → ${bobResult.status}`);

  // The loser re-reads the current value and decides again with the new token.
  const current = await bob.get('refs/draft.json');
  const retry = await bob.putIfMatch('refs/draft.json', json({ version: 3, by: 'bob', after: JSON.parse(current.body).by }), current.token);
  console.log(`bob re-read version ${JSON.parse(current.body).version} and retried → ${retry.status}`);

  // An uncertain write: the write committed but its response was lost (injected here).
  alice.injectFault({ op: 'putCreateOnly', key: 'objects/report.json', when: 'after' });
  try {
    await alice.putCreateOnly('objects/report.json', json({ ok: true }), 'application/json');
  } catch (error) {
    if (!(error instanceof StoreError) || error.kind !== 'ambiguous') throw error;
    console.log(`putCreateOnly → StoreError(${error.kind}): the outcome is unknown, so read the key`);
    const check = await alice.get('objects/report.json');
    console.log(`resolved by a read → ${check.status === 'ok' ? 'the write was applied' : 'the write was not applied'}`);
  }

  const final = await alice.get('refs/draft.json');
  console.log(`final refs/draft.json: ${final.body.toString('utf8')}`);
  alice.close();
  bob.close();
} finally {
  rmSync(temp, { recursive: true, force: true });
}
console.log('conditional-update: done');
