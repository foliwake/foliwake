// A data backup (src/server/data-backup.ts) of a site whose filesystem store holds a catalog journal, taken while
// another process commits: the restored store reads as a whole journal (no failure), its state is the replay of a
// prefix of the journal at the time, a reader that read further before the restore refuses the shorter journal, and
// a reopened catalog writes on.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { digestRecord } from '@foliwake/versioned-repository/canonical';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { replay } from '../../dist/catalog/journal/replay.js';
import { backupDataDir, restoreDataDir } from '../../dist/server/data-backup.js';
import { catalogOf, chainOf, createPicture, freshScope, request } from './journal-helpers.js';

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'journal-child.mjs');
const COMMITS = 1000;
const CHILD_MS = 90_000;

const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-catalog-backup-'));
const children = new Set();
after(() => {
  for (const proc of children) proc.kill('SIGKILL');
  rmSync(base, { recursive: true, force: true });
});

/** A child committing `COMMITS` pictures; resolves when it exits. */
function committing(root, scope) {
  const proc = spawn(process.execPath, ['--no-warnings', CHILD, root, JSON.stringify(scope), String(COMMITS), 'bk']);
  children.add(proc);
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => (stdout += chunk));
  proc.stderr.on('data', (chunk) => (stderr += chunk));
  const timer = setTimeout(() => proc.kill('SIGKILL'), CHILD_MS);
  const started = new Promise((resolve) => proc.stdout.once('data', resolve));
  const done = new Promise((resolve) => {
    proc.once('exit', (code) => {
      clearTimeout(timer);
      children.delete(proc);
      resolve({ code, stdout, stderr });
    });
  });
  proc.stdin.end('g');
  const running = () => proc.exitCode === null && proc.signalCode === null;
  return { started, done, running };
}

/** A store whose client can be replaced under a catalog that keeps its cache (a restore under a reader). */
function swappableStore(initial) {
  const view = { current: initial, kind: initial.kind };
  view.get = (key) => view.current.get(key);
  view.putCreateOnly = (key, bytes, type) => view.current.putCreateOnly(key, bytes, type);
  view.putIfMatch = (key, bytes, token, type) => view.current.putIfMatch(key, bytes, token, type);
  return view;
}

test(
  'a backup taken while a process commits restores to a whole journal that takes writes',
  { timeout: 120_000 },
  async () => {
    const data = path.join(base, 'data');
    const root = path.join(data, 'storage', 'example');
    mkdirSync(path.join(data, 'storage'), { recursive: true, mode: 0o700 });
    createFilesystemStore({ root }).close();
    const scope = freshScope();
    const child = committing(root, scope);
    await child.started;
    const archive = path.join(base, 'backup.tar.gz');
    const summary = await backupDataDir(data, archive);
    assert.equal(summary.databases, 1);
    assert.ok(child.running(), 'the backup was taken while the other process committed');
    const ended = await child.done;
    assert.equal(ended.code, 0, ended.stderr);
    const swappable = swappableStore(createFilesystemStore({ root }));
    const before = catalogOf(swappable, scope);
    const journal = (await chainOf(swappable, scope)).map(({ entry }) => entry);
    assert.equal(journal.length, COMMITS + 1);
    assert.equal((await before.read()).state.seq, COMMITS + 1, 'a reader with the whole journal in its cache');
    swappable.current.close();

    await restoreDataDir(data, archive, { replace: true });
    swappable.current = createFilesystemStore({ root });
    try {
      const restored = await catalogOf(swappable, scope).read();
      assert.equal(restored.failure, null);
      const seq = restored.state.seq;
      assert.ok(seq >= 2 && seq < COMMITS + 1, `restored up to entry ${seq}, a prefix of the journal`);
      assert.equal(digestRecord(restored.state), digestRecord(replay(scope, journal.slice(0, seq))));
      // A reader that read the whole journal before the restore does not take the shorter one for the journal:
      // a restore is made with the writers stopped, and the processes are started again (contract §5).
      const again = await before.read();
      // Its kept prefix ends at an entry the restored store no longer holds.
      assert.match(again.failure, new RegExp(`${String(COMMITS + 1).padStart(12, '0')}\\.json is missing`));
      await assert.rejects(before.commit(request([createPicture(scope, 'refused')])), { code: 'CATALOG_INTEGRITY' });
      const next = await catalogOf(swappable, scope).commit(request([createPicture(scope, 'after/restore')]));
      assert.deepEqual(next, { result: 'applied', seq: seq + 1 });
    } finally {
      swappable.current.close();
    }
  },
);
