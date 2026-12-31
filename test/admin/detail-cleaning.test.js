// When the server looks after the old operations of its sites (src/admin/detail-cleaning.ts): the times, the order, the
// retries, the end, and what the log says. The clock is the test's, and the looks are stand-ins.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';

import { startDetailCleaning } from '../../dist/admin/detail-cleaning.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GOOD = { result: 'good', reason: null, blocker: null, removed: null, isLockForeign: false };
const BUSY = { ...GOOD, result: 'busy', reason: 'the site is busy' };
const blockedBy = (reason, operation = 'co_1') => {
  const blocker = { reason, operation, detail: 'its record cannot be read' };
  return { ...GOOD, result: 'blocked', reason: blocker.detail, blocker };
};

let cleaning;
let looks;
let lines;
beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  looks = [];
  lines = [];
});
afterEach(async () => {
  await cleaning.stop();
  mock.timers.reset();
});

/** `answer`: what a look finds; an Error is thrown. */
function start(answer = () => GOOD, { sites = ['one'], ...more } = {}) {
  cleaning = startDetailCleaning({
    sites: async () => (typeof sites === 'function' ? sites() : sites).map((id) => ({ id })),
    look: async (site, signal) => {
      looks.push([site, Date.now() / MINUTE]);
      const found = await answer(site, signal);
      if (found instanceof Error) throw found;
      return found && { site, at: new Date().toISOString(), ...found };
    },
    log: (line) => lines.push(line),
    random: () => 0,
    ...more,
  });
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
async function pass(ms, step = MINUTE) {
  for (let done = 0; done < ms; done += step) {
    mock.timers.tick(step);
    await settle();
  }
}

test('first some minutes after the start, then every six hours, one site after the other', async () => {
  start(() => GOOD, { sites: ['one', 'two'] });
  await pass(9 * MINUTE);
  assert.deepEqual(looks, []);
  await pass(MINUTE);
  assert.deepEqual(looks, [
    ['one', 10],
    ['two', 10],
  ]);
  await pass(6 * HOUR - 10 * MINUTE);
  assert.deepEqual(looks.slice(2), [
    ['one', 360],
    ['two', 360],
  ]);
  assert.deepEqual(lines, []);
});

test('two looks never run at once, and a slow one does not lose the others', async () => {
  let running = 0;
  const waiting = [];
  start(
    async () => {
      assert.equal(++running, 1);
      await new Promise((resolve) => waiting.push(resolve));
      running--;
      return GOOD;
    },
    { sites: ['one', 'two'] },
  );
  const [first, second] = [cleaning.runOnce(), cleaning.runOnce()];
  for (let i = 0; i < 4; i++) {
    await settle();
    waiting.shift()();
  }
  await Promise.all([first, second]);
  assert.equal(looks.length, 4);
});

test('a busy site is tried again, each time later; a good look ends that', async () => {
  const answers = [BUSY, blockedBy('unfinished'), { ...GOOD, result: 'changed' }, GOOD];
  start(() => answers.shift() ?? GOOD);
  await pass(5 * HOUR);
  assert.deepEqual(
    looks.map(([, at]) => at),
    [10, 20, 40, 80],
  );
  assert.deepEqual(lines, []);
});

test('the delay varies, and a site that stays busy is not tried more often than that', async () => {
  start(() => BUSY, { random: () => 0.5 });
  await pass(5.9 * HOUR);
  assert.deepEqual(
    looks.map(([, at]) => at),
    [10, 25, 55, 115, 235],
  );
});

test('a damaged state is no matter of waiting: no retry, and the log has it once', async () => {
  start(() => blockedBy('unreadable'));
  await pass(13 * HOUR);
  assert.equal(looks.length, 3);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /site one: .*operation co_1: its record cannot be read/);
});

test('what was removed is in the log', async () => {
  start(() => ({ ...GOOD, removed: { previews: 3, publications: 1, syncs: 2, bytes: 1_500_000, batches: 1 } }));
  await pass(10 * MINUTE);
  assert.deepEqual(lines, ['[operations] site one: the long lists of 6 old operation(s) were removed, 1.5 MB']);
});

test('a look that ends with the server still says what it removed', async () => {
  const removed = { previews: 0, publications: 0, syncs: 20, bytes: 1e6, batches: 1 };
  start(async (_site, signal) => {
    await new Promise((resolve) => signal.addEventListener('abort', resolve));
    return { ...GOOD, result: 'stopped', removed };
  });
  await pass(10 * MINUTE);
  await cleaning.stop();
  assert.match(lines[0], /of 20 old operation\(s\) were removed/);
});

test('a lock that only a person can remove is in the log once, with the way out', async () => {
  start(() => ({ ...BUSY, isLockForeign: true }));
  await pass(60 * MINUTE);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /the site is busy\. If that process is surely gone, .*operation recover --break-lock/);
});

test('a period that begins again and again is in the log once, with what to do', async () => {
  start(() => ({ ...GOOD, result: 'held', reason: 'the seven days began again. To remove what is due, run `x`' }));
  await pass(13 * HOUR);
  assert.deepEqual([looks.length, lines.length], [3, 1]);
  assert.match(lines[0], /began again\. To remove what is due, run `x`$/);
});

test('the lock of another site is told without the advice to take it away', async () => {
  start(() => ({ ...blockedBy('other-site', null), reason: 'it belongs to another site', isLockForeign: true }));
  await pass(10 * MINUTE);
  assert.match(lines[0], /it belongs to another site$/);
});

test('a look that fails does not keep the next site from its turn', async () => {
  start((site) => (site === 'one' ? new Error('no process') : GOOD), { sites: ['one', 'two'] });
  await pass(10 * MINUTE);
  assert.equal(looks.length, 2);
  assert.match(lines[0], /site one: .*no process/);
});

test('sites that cannot be read are said, and the next pass goes on', async () => {
  let isBroken = true;
  const sites = () => {
    if (isBroken) throw new Error('no configuration');
    return ['one'];
  };
  start(() => GOOD, { sites });
  await pass(10 * MINUTE);
  assert.match(lines[0], /no configuration/);
  isBroken = false;
  await pass(6 * HOUR);
  assert.equal(looks.length, 1);
});

test('the end of the server: the look is told, it is waited for, and no other one begins', async () => {
  let isEnded = false;
  start(
    async (_site, signal) => {
      await new Promise((resolve) => signal.addEventListener('abort', resolve));
      isEnded = true;
      return BUSY;
    },
    { sites: ['one', 'two'] },
  );
  await pass(10 * MINUTE);
  await cleaning.stop();
  assert.equal(isEnded, true);
  await pass(12 * HOUR);
  assert.equal(looks.length, 1);
});
