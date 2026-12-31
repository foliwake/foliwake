// How the processes of the dashboard take turns (src/admin/site-turns.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { setImmediate as soon } from 'node:timers/promises';

import { SiteTurns } from '../../dist/admin/site-turns.js';

let turns;
let started;
let finish;
beforeEach(() => {
  turns = new SiteTurns(2);
  started = [];
  finish = {};
});

/** Work that goes on until `finish[name]` is called. */
const begin = (site, name) =>
  turns.run(site, () => {
    started.push(name);
    return new Promise((resolve, reject) => {
      finish[name] = (error) => (error ? reject(error) : resolve(name));
    });
  });

test('one at a time for a site; what waits for it keeps no other site from its turn', async () => {
  const first = begin('a', 'a1');
  const second = begin('a', 'a2');
  begin('b', 'b1');
  await soon();
  assert.deepEqual(started, ['a1', 'b1']);
  finish.a1();
  assert.equal(await first, 'a1');
  await soon();
  assert.deepEqual(started, ['a1', 'b1', 'a2']);
  finish.a2();
  assert.equal(await second, 'a2');
});

test('two at a time for the server, in the order in which they were asked for', async () => {
  for (const site of ['a', 'b', 'c', 'd']) begin(site, site);
  await soon();
  assert.deepEqual(started, ['a', 'b']);
  finish.b();
  await soon();
  assert.deepEqual(started, ['a', 'b', 'c']);
});

test('work that fails gives its turn back, and the failure to whoever asked', async () => {
  const failing = begin('a', 'a1');
  begin('a', 'a2');
  await soon();
  finish.a1(new Error('broken'));
  await assert.rejects(failing, /broken/);
  await soon();
  assert.deepEqual(started, ['a1', 'a2']);
});
