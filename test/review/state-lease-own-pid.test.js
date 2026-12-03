// Regression of recover-concurrent-state.test.js: a stale lease whose pid equals the CURRENT
// process pid (PID reuse; typical when the CLI runs as a low, reused PID in a
// fresh container or after a reboot) is treated as live: processAlive(own pid)
// is true, so the process waits for itself and fails with STATE_LOCKED naming
// its own pid. A lease this instance does not hold but that carries our own
// pid on our own host can only be stale.
//
// (Related, not asserted here: a lease recorded under another hostname is never
// taken over and there is no CLI escape hatch — a crash followed by a hostname
// change (macOS network change, new container ID as hostname) blocks every
// mutating command, including `recover`, until the row is deleted by hand.)
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { createStateLock } from '../../dist/shared/state-lock.js';

test('a stale lease carrying this process\'s own pid is taken over', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-rereview-own-pid-'));
  const db = new DatabaseSync(path.join(dir, 'state.sqlite'));
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    const lock = createStateLock(db, { waitMs: 200, pollMs: 10 });
    // Left by a crashed earlier process that had the same pid on this host.
    db.prepare("INSERT INTO state_lock (id, owner, pid, host, command, acquired_at) VALUES (1, 'crashed-earlier', ?, ?, 'publish', '2026-01-01T00:00:00Z')").run(process.pid, os.hostname());
    const result = await lock.run('recover', async () => 'ran').catch((error) => error);
    assert.equal(result, 'ran', result?.message);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
