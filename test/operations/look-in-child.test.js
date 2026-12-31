// The server's look at a site in a process of its own (src/operations/detail-removal/look-in-child.ts): what it
// answers, and how it ends with the server.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { lookAfterSite } from '../../dist/operations/detail-removal/look-after.js';
import { doInChild } from '../../dist/operations/detail-removal/look-in-child.js';
import { noteSeen, openForNotes } from '../../dist/operations/detail-removal/looks.js';
import { openDatabase } from '../../dist/publish/db.js';
import {
  DUE,
  assertWholeBatches,
  dueHistory,
  filledSite,
  records,
  removedIds,
  withDatabase,
} from './detail-apply-site.js';
import { addCore, addIntent, fillLarge, intentOf } from './detail-removal-site.js';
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

const look = (configFile, site, signal) => doInChild({ configFile, site, task: { kind: 'look' } }, signal);

/** Enough old syncs for many batches, each with a pause of a second after it. */
function longHistory(db) {
  for (let i = 0; i < 200; i++) addCore(db, { id: `co_${i}`, days: 200 });
  addIntent(db, { id: 'op_1', days: 200, intent: intentOf() });
}

/** Read from the head of the file, without a lock: whether it has a write-ahead log. */
function isLogOn(file) {
  const handle = openSync(file, 'r');
  const head = Buffer.alloc(20);
  readSync(handle, head, 0, head.length, 0);
  closeSync(handle);
  return head[18] === 2;
}

async function until(isTrue, everyMs = 20) {
  const end = performance.now() + 20_000;
  while (!isTrue()) {
    assert.ok(performance.now() < end, 'it did not come to that');
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

describe('a look in a process of its own', T, () => {
  test('it reads the configuration itself, removes what is due, and answers', async () => {
    const { file, site } = await readySite();
    const found = await look(file, 'docs', new AbortController().signal);
    assert.deepEqual([found.site, found.result], ['docs', 'good']);
    for (const id of DUE) assert.ok(removedIds(site).includes(id), id);
    assertWholeBatches(site);
  });

  test('a site that the configuration does not have any more; a configuration that cannot be read', async () => {
    const { file } = await readySite();
    const { signal } = new AbortController();
    assert.equal(await look(file, 'gone', signal), null);
    await assert.rejects(look(`${file}.not`, 'docs', signal), /cannot read the file/);
  });

  test('the numbers, and a decision about them: the right, then the approval, then the removal', async () => {
    const { file, site } = await readySite(longHistory);
    const { signal } = new AbortController();
    const request = (task) => ({ configFile: file, site: 'docs', task });
    const { report, seen, basis } = await doInChild(request({ kind: 'show' }), signal);
    assert.equal(report.blocked, null);
    const decision = { id: 'first', choice: 'remove', seen, basis, scannedAt: report.scannedAt, by: 'user:owner' };
    const before_ = records(site).approvals;
    const order = [];
    const mayApprove = async () => {
      await new Promise((resolve) => setTimeout(resolve, 200)); // the process waits for the answer
      order.push(['asked', records(site).runs.length, removedIds(site).length]);
      return true;
    };
    const onApproved = () => order.push(['approved', records(site).approvals.length, removedIds(site).length < 200]);
    const { cleaning } = await doInChild(request({ kind: 'decide', decision }), signal, { mayApprove, onApproved });
    assert.deepEqual([cleaning.ended, cleaning.approved, before_.length], ['done', 90, 1]);
    assert.deepEqual(order, [
      ['asked', 0, 0],
      ['approved', 1, true],
    ]);
    assert.equal(removedIds(site).length, 200);
  });

  test('a decision without a clear yes of the server writes nothing', async () => {
    const { file, site } = await filledSite(root);
    const { signal } = new AbortController();
    const request = (task) => ({ configFile: file, site: 'docs', task });
    const failing = async () => {
      throw new Error('the accounts cannot be read');
    };
    for (const mayApprove of [undefined, async () => false, async () => 'yes', failing]) {
      const { report, seen, basis } = await doInChild(request({ kind: 'show' }), signal);
      const decision = { id: 'first', choice: 'remove', seen, basis, scannedAt: report.scannedAt, by: 'user:owner' };
      const onApproved = () => assert.fail('it was approved');
      const parent = mayApprove && { mayApprove, onApproved };
      const { cleaning } = await doInChild(request({ kind: 'decide', decision }), signal, parent);
      assert.deepEqual([cleaning.ended, cleaning.approved], ['not-allowed', null]);
    }
    assert.deepEqual([records(site), removedIds(site)], [{ approvals: [], runs: [] }, []]);
  });

  test('the server is gone while the process waits for its answer: nothing is written', async () => {
    const { file, site } = await filledSite(root);
    const { signal } = new AbortController();
    const { report, seen, basis } = await doInChild({ configFile: file, site: 'docs', task: { kind: 'show' } }, signal);
    const decision = { id: 'first', choice: 'keep', seen, basis, scannedAt: report.scannedAt, by: 'user:owner' };
    const child = fork(CHILD, [], { execArgv: ['--no-warnings'], timeout: 30_000 });
    const ended = once(child, 'exit');
    child.send({ configFile: file, site: 'docs', task: { kind: 'decide', decision } });
    const [message] = await once(child, 'message');
    assert.deepEqual(message, { asks: 'may-approve' });
    child.disconnect();
    assert.deepEqual(await ended, [0, null]);
    assert.deepEqual(records(site).approvals, []);
  });

  test('a site whose entry is wrong does not keep the looks from the others', async () => {
    const { file, site } = await readySite();
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.sites.push({ ...config.sites[0], id: 'broken', stateDir: 7 });
    writeFileSync(file, JSON.stringify(config));
    const { signal } = new AbortController();
    assert.equal((await look(file, 'docs', signal)).result, 'good');
    assert.ok(removedIds(site).length >= DUE.length);
    await assert.rejects(look(file, 'broken', signal), /stateDir/);
  });

  test('the server ends: the process ends after its batch, and the journal says how it ended', async () => {
    const { file, site } = await readySite(longHistory);
    const stop = new AbortController();
    const looking = look(file, 'docs', stop.signal);
    await until(() => removedIds(site).length > 0);
    const started = performance.now();
    stop.abort();
    const ended = await looking;
    assert.ok(performance.now() - started < 5000);
    const count = removedIds(site).length;
    assert.ok(count > 0 && count < 200, String(count));
    assertWholeBatches(site);
    assert.equal(records(site).runs[0].ended, 'stopped');
    assert.deepEqual([ended.result, ended.removed.syncs + ended.removed.previews], ['stopped', count]);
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
    child.send({ configFile: file, site: 'docs', task: { kind: 'look' } });
    await until(() => removedIds(site).length > 0);
    child.disconnect();
    assert.deepEqual(await ended, [0, null]);
    assert.ok(removedIds(site).length < 200);
    assert.equal(records(site).runs[0].ended, 'stopped');
  });

  test('a publisher that opens a large restored database during a look does not wait for the read', async () => {
    const { file, site } = await filledSite(root, (db) => fillLarge(db, 120));
    withDatabase(site, (db) => db.exec('PRAGMA journal_mode = DELETE')); // as a restore leaves it
    let isEnded = false;
    const looking = look(file, 'docs', new AbortController().signal).finally(() => {
      isEnded = true;
    });
    await until(() => isLogOn(site.dbPath) || isEnded, 1);
    assert.equal(isEnded, false, 'the log was turned on before the read');
    const waits = [];
    while (!isEnded) {
      const started = performance.now();
      openDatabase(site.dbPath).close();
      waits.push(performance.now() - started);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(['good', 'busy'].includes((await looking).result)); // busy: its note met one of these openings
    assert.ok(waits.length > 5 && Math.max(...waits) < 500, `${waits.length} times, ${Math.max(...waits)} ms`);
  });

  test('the environment of the server does not reach the process', async () => {
    const { file } = await readySite();
    process.env.NODE_OPTIONS = '--no-such-option'; // a process that got it would not start
    try {
      const { result } = await look(file, 'docs', new AbortController().signal);
      assert.equal(result, 'good');
    } finally {
      delete process.env.NODE_OPTIONS;
    }
  });

  test('a process that was killed with the lock: on this computer the next look goes on by itself', async () => {
    const { file, site } = await readySite(longHistory);
    const child = fork(CHILD, [], { execArgv: ['--no-warnings'], timeout: 30_000 });
    const ended = once(child, 'exit');
    child.send({ configFile: file, site: 'docs', task: { kind: 'look' } });
    await until(() => removedIds(site).length > 0);
    child.kill('SIGKILL');
    await ended;
    withDatabase(site, (db) => {
      const sql = `INSERT OR REPLACE INTO state_lock (id, owner, pid, host, command, acquired_at)
        VALUES (1, 'gone', ?, ?, 'operation gc', ?)`;
      db.prepare(sql).run(child.pid, os.hostname(), new Date().toISOString());
    });
    const { result } = await lookAfterSite({ site, pauseMs: 0 });
    assert.deepEqual([result, removedIds(site).length], ['good', 200]);
    assertWholeBatches(site);
  });

  test('after the end of the server no process starts', async () => {
    assert.equal(await look('none.json', 'docs', AbortSignal.abort()), null);
  });
});
