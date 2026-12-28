// The sum of what is reserved on the server's disk (src/files/upload/disk-reservations.ts): a byte counts as reserved
// until it is written and as missing from the free space after, never as both and never as neither. The disk of these
// tests is a number, from which every written byte is taken.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  endReservation,
  hasRoom,
  joinReservation,
  measure,
  reserveDisk,
} from '../../dist/files/upload/disk-reservations.js';
import * as ledger from '../../dist/files/upload/spool-ledger.js';

const dirs = new Set();
const holds = [];
let free;
let clock = 0;
beforeEach(() => {
  clock += 1000;
});
afterEach(() => {
  for (const hold of holds.splice(0)) hold.release(clock);
  for (const dir of dirs) {
    endReservation(dir);
    for (const name of ledger.chargedNames(dir)) ledger.discharge(dir, name);
  }
  dirs.clear();
});

function dirOf(name) {
  const dir = `/scratch-${clock}/${name}`;
  dirs.add(dir);
  return dir;
}
const disk = (capacity) => {
  free = capacity;
  return async () => free;
};
/** Reserves the need of a new upload when there is room for it; null when not. */
async function reserve(dir, need, freeBytes, since = clock - 100) {
  const measured = await measure(dir, since, freeBytes);
  if (!hasRoom(measured, { dir, need, since, keptFree: 0 })) return null;
  const hold = reserveDisk(dir, need);
  holds.push(hold);
  return hold;
}
/** A part that arrives: charged whole at once, written as `write` says. */
function arriving(dir, name, bytes) {
  let written = 0;
  ledger.charge(dir, name, bytes, () => written);
  return (more) => {
    written += more;
    free -= more;
  };
}
const copyOf = (sizes) =>
  new ReadableStream({
    start(controller) {
      for (const size of sizes) controller.enqueue(new Uint8Array(size));
      controller.close();
    },
  });

describe('room on the disk', () => {
  test('a part that is announced and has not arrived is still reserved', async () => {
    const ask = disk(100);
    const first = dirOf('first');
    assert.ok(await reserve(first, { spool: 60, copy: 0 }, ask));
    const write = arriving(first, 'a.tmp', 50);
    assert.equal(await reserve(dirOf('second'), { spool: 41, copy: 0 }, ask), null);
    write(50);
    assert.equal(await reserve(dirOf('third'), { spool: 41, copy: 0 }, ask), null, 'written: not free any more');
    assert.ok(await reserve(dirOf('fourth'), { spool: 40, copy: 0 }, ask), 'and not counted twice');
  });

  test('of two that ask at once the second sees the first', async () => {
    const ask = disk(100);
    const need = { spool: 30, copy: 30 };
    const answers = await Promise.all([reserve(dirOf('a'), need, ask), reserve(dirOf('b'), need, ask)]);
    assert.equal(answers.filter((hold) => hold !== null).length, 1);
  });

  test('bytes written while the disk is asked are not taken for free ones', async () => {
    disk(100);
    const first = dirOf('first');
    await reserve(first, { spool: 60, copy: 0 }, async () => free);
    const write = arriving(first, 'a.tmp', 60);
    const answersLate = async () => {
      const seen = free;
      write(60);
      return seen;
    };
    assert.equal(await reserve(dirOf('second'), { spool: 41, copy: 0 }, answersLate), null);
  });

  test('a file that is unlinked while the disk is asked is not room that nobody needs', async () => {
    disk(100);
    const first = dirOf('first');
    await reserve(first, { spool: 60, copy: 0 }, async () => free);
    arriving(first, 'a.tmp', 60)(60);
    const unlinks = async () => {
      ledger.leaveDisk(first, 'a.tmp');
      free += 60;
      return free;
    };
    assert.equal(await reserve(dirOf('second'), { spool: 41, copy: 0 }, unlinks), null);
  });

  test('the stored copy is reserved until it is written, piece by piece', async () => {
    const ask = disk(200);
    const first = dirOf('first');
    const hold = await reserve(first, { spool: 50, copy: 50 }, ask);
    arriving(first, 'a.part', 50)(50);
    assert.equal(await reserve(dirOf('b'), { spool: 101, copy: 0 }, ask), null);
    for await (const piece of hold.copying(copyOf([20, 30]))) free -= piece.byteLength;
    assert.equal(free, 100);
    assert.ok(await reserve(dirOf('c'), { spool: 100, copy: 0 }, ask));
  });

  test('a copy that is tried again is reserved again', async () => {
    const ask = disk(100);
    const hold = await reserve(dirOf('a'), { spool: 0, copy: 60 }, ask);
    for await (const _piece of hold.copying(copyOf([60])));
    hold.copying(copyOf([60]));
    assert.equal(await reserve(dirOf('b'), { spool: 41, copy: 0 }, ask), null);
  });
});

describe('the life of a reservation', () => {
  const NEED = { spool: 60, copy: 0 };

  test('one that is held never lapses; one that is idle does', async () => {
    const ask = disk(100);
    const dir = dirOf('a');
    const hold = await reserve(dir, NEED, ask);
    const later = clock + 1_000_000;
    assert.equal(await reserve(dirOf('b'), NEED, ask, later), null);
    hold.release(later);
    assert.equal(await reserve(dirOf('b'), NEED, ask, later - 1), null, 'its time begins when it is let go');
    assert.ok(await reserve(dirOf('b'), NEED, ask, later));
    assert.equal(joinReservation(dir, later), null);
  });

  test('requests of one session share one, which lives until the last lets go', async () => {
    const ask = disk(100);
    const dir = dirOf('a');
    const first = await reserve(dir, NEED, ask);
    const second = joinReservation(dir, clock);
    first.release(clock);
    first.release(clock);
    assert.equal(await reserve(dirOf('b'), NEED, ask, clock + 1), null);
    second.release(clock);
    assert.ok(await reserve(dirOf('b'), NEED, ask, clock + 1));
  });

  test('an ended session gives its parts back at once and its copy when that is done', async () => {
    const ask = disk(100);
    const dir = dirOf('a');
    const hold = await reserve(dir, { spool: 40, copy: 40 }, ask);
    endReservation(dir);
    assert.equal(await reserve(dirOf('b'), { spool: 61, copy: 0 }, ask), null, 'its copy is still on its way');
    const beside = await reserve(dirOf('c'), { spool: 60, copy: 0 }, ask);
    beside.release(0);
    hold.release(clock);
    assert.ok(await reserve(dirOf('d'), { spool: 100, copy: 0 }, ask));
  });
});
