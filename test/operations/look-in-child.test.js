// The server's look at a site in a process of its own (src/operations/detail-removal/look-in-child.ts): what it
// answers, and how it ends with the server.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { lookInChild } from '../../dist/operations/detail-removal/look-in-child.js';
import { noteSeen, openForNotes } from '../../dist/operations/detail-removal/looks.js';
import {
  DUE,
  assertWholeBatches,
  dueHistory,
  filledSite,
  records,
  removedIds,
  withDatabase,
} from './detail-apply-site.js';
import { addCore, addIntent, intentOf } from './detail-removal-site.js';
import { approve, noted } from './look-after-site.js';

const CHILD = fileURLToPath(new URL('../../dist/operations/detail-removal/look-child.js', import.meta.url));
const T = { timeout: 60_000 };
const HOUR_MS = 60 * 60 * 1000;
let root;
before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-look-in-child-'));
});
after(() => rmSync(root, { recursive: true, force: true }));

/** A site that the clock of this computer has seen for the last eight days, with operations that are due. */
async function readySite(fill = dueHistory) {
  const { file, site } = await filledSite(root, fill);
  approve(site, 90);
  const db = openForNotes(site.dbPath);
  for (let hours = 8 * 24; hours > 0; hours -= 24) {
    const at = new Date(Date.now() - hours * HOUR_MS);
    noteSeen(db, site.id, at.toISOString(), () => at);
  }
  db.close();
  return { file, site };
}

/** Enough old syncs for many batches, each with a pause of a second after it. */
function longHistory(db) {
  for (let i = 0; i < 200; i++) addCore(db, { id: `co_${i}`, days: 200 });
  addIntent(db, { id: 'op_1', days: 200, intent: intentOf() });
}

async function until(isTrue) {
  for (let tries = 0; !isTrue(); tries++) {
    assert.ok(tries < 1000, 'it did not come to that');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('a look in a process of its own', T, () => {
  test('it reads the configuration itself, removes what is due, and answers', async () => {
    const { file, site } = await readySite();
    const look = await lookInChild({ configFile: file, site: 'docs' }, new AbortController().signal);
    assert.deepEqual([look.site, look.result], ['docs', 'good']);
    for (const id of DUE) assert.ok(removedIds(site).includes(id), id);
    assertWholeBatches(site);
  });

  test('a site that the configuration does not have any more; a configuration that cannot be read', async () => {
    const { file } = await readySite();
    const { signal } = new AbortController();
    assert.equal(await lookInChild({ configFile: file, site: 'gone' }, signal), null);
    await assert.rejects(lookInChild({ configFile: `${file}.not`, site: 'docs' }, signal), /cannot read the file/);
  });

  test('the server ends: the process ends after its batch, and the journal says how it ended', async () => {
    const { file, site } = await readySite(longHistory);
    const stop = new AbortController();
    const looking = lookInChild({ configFile: file, site: 'docs' }, stop.signal);
    await until(() => removedIds(site).length > 0);
    const started = performance.now();
    stop.abort();
    assert.equal(await looking, null);
    assert.ok(performance.now() - started < 5000);
    const count = removedIds(site).length;
    assert.ok(count > 0 && count < 200, String(count));
    assertWholeBatches(site);
    assert.equal(records(site).runs[0].ended, 'stopped');
    assert.equal(
      withDatabase(site, (db) => db.prepare('SELECT count(*) AS n FROM state_lock').get().n),
      0,
    );
    assert.equal(noted(site).good_at, null);
  });

  test('the server is gone without a word: the process ends after its batch', async () => {
    const { file, site } = await readySite(longHistory);
    const child = fork(CHILD, [], { execArgv: ['--no-warnings'], timeout: 30_000 });
    const ended = once(child, 'exit');
    child.send({ configFile: file, site: 'docs' });
    await until(() => removedIds(site).length > 0);
    child.disconnect();
    assert.deepEqual(await ended, [0, null]);
    assert.ok(removedIds(site).length < 200);
    assert.equal(records(site).runs[0].ended, 'stopped');
  });

  test('after the end of the server no process starts', async () => {
    assert.equal(await lookInChild({ configFile: 'none.json', site: 'docs' }, AbortSignal.abort()), null);
  });
});
