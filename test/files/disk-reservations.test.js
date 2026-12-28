// The sum of what is reserved on the server's disk (src/files/upload/disk-reservations.ts): a byte counts as reserved
// until the disk has taken it and as missing from the free space after, and where that cannot be told it counts twice,
// never not at all. The disk of these tests is a number; its answers and its writes can be held at any point.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

import { ADMISSIONS_AT_ONCE, endReservation, fitsNow, holdDisk } from '../../dist/files/upload/disk-reservations.js';
import { DISK_ANSWERS_MS } from '../../dist/files/upload/disk-question.js';
import * as ledger from '../../dist/files/upload/spool-ledger.js';

const dirs = new Set();
const holds = [];
let disk;
let clock = 0;

/** What a disk has free. `asking`: held at one of the two sides of reading that number. */
class Disk {
  asked = 0;
  before = async () => {};
  after = async () => {};
  constructor(free, name = `disk-${clock}`) {
    this.free = free;
    this.name = name;
  }
  freeBytes = async () => {
    this.asked += 1;
    await this.before();
    const { free } = this;
    await this.after();
    return free;
  };
}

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

const requestOf = (dir, spool, copy = 0, since = clock - 100) => ({
  ...{ dir, need: { spool, copy }, since },
  ...{ keptFree: 0, disk: disk.name, freeBytes: disk.freeBytes, signal: undefined },
});
async function reserve(name, ...need) {
  const hold = await holdDisk(requestOf(dirOf(name), ...need));
  if (hold !== null) holds.push(hold);
  return hold;
}
const fits = (bytes) => fitsNow(requestOf(null, bytes));

/** A part of `name` that is announced; `write`: the disk takes so many bytes of it, `remove`: it is unlinked. */
function partOf(name, bytes, file = 'a.tmp') {
  const dir = dirOf(name);
  ledger.charge(dir, file, bytes);
  return {
    write(more) {
      disk.free -= more;
      ledger.wrote(dir, file, more);
    },
    remove() {
      const taken = ledger.onDiskIn(dir);
      ledger.leaveDisk(dir, file);
      disk.free += taken;
      ledger.discharge(dir, file);
    },
  };
}
const gate = () => {
  const made = {};
  made.opened = new Promise((resolve) => (made.open = resolve));
  return made;
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('room on the disk', () => {
  test('a part that is announced and has not arrived is still reserved', async () => {
    disk = new Disk(100);
    assert.ok(await reserve('first', 60));
    const part = partOf('first', 50);
    assert.equal(await fits(41), false);
    part.write(50);
    assert.equal(await fits(41), false, 'written: not free any more');
    assert.equal(await fits(40), true, 'and not counted twice');
  });

  test('uploads that ask at once are judged one after the other, each with those before it', async () => {
    disk = new Disk(100);
    const held = gate();
    disk.after = () => held.opened;
    const answers = ['a', 'b', 'c', 'd'].map((name) => reserve(name, 20, 20));
    await settle();
    assert.equal(disk.asked, 1, 'the disk is asked for one at a time');
    held.open();
    assert.equal((await Promise.all(answers)).filter((hold) => hold !== null).length, 2);
  });

  test('two requests of one session at once have one reservation', async () => {
    disk = new Disk(100);
    const both = await Promise.all([reserve('a', 60), reserve('a', 60)]);
    assert.ok(both.every((hold) => hold !== null));
    assert.equal(disk.asked, 1);
    assert.equal(await fits(40), true);
  });

  test('a disk that fails admits nobody, and the next one is judged', async () => {
    disk = new Disk(100);
    disk.before = () => Promise.reject(new Error('no such disk'));
    await assert.rejects(reserve('a', 1), /no such disk/);
    disk.before = async () => {};
    assert.ok(await reserve('b', 100));
  });
});

describe('those who wait to be judged', () => {
  /** A disk whose answers are held; `open()` gives them. */
  function heldDisk() {
    disk = new Disk(100);
    const held = gate();
    disk.after = () => held.opened;
    return held;
  }
  const outcomeOf = (work) => {
    const seen = { value: null };
    work.then(
      (value) => (seen.value = value ?? 'none'),
      (error) => (seen.value = error.code ?? error.message),
    );
    return seen;
  };

  test('are bounded: one more is told to ask again, and there is a place later', async () => {
    const held = heldDisk();
    const waiting = Array.from({ length: ADMISSIONS_AT_ONCE }, () => fits(1));
    for (const refused of [fits(1), reserve('a', 1)]) {
      await assert.rejects(refused, (error) => {
        assert.deepEqual([error.status, error.code], [503, 'FILE_UPLOADS_BUSY']);
        return error.detail.retryAfter > 0;
      });
    }
    held.open();
    assert.deepEqual(new Set(await Promise.all(waiting)), new Set([true]));
    assert.equal(await fits(1), true);
  });

  test('leave at once when their client does, in the queue or judged, and reserve nothing', async () => {
    const held = heldDisk();
    const leave = [new AbortController(), new AbortController()];
    const [judged, queued] = leave.map(({ signal }, index) =>
      outcomeOf(holdDisk({ ...requestOf(dirOf(`gone-${index}`), 60), signal })),
    );
    const last = reserve('stays', 60);
    await settle();
    leave[1].abort(new Error('left'));
    await settle();
    assert.deepEqual([judged.value, queued.value], [null, 'left']);
    leave[0].abort(new Error('left'));
    await settle();
    assert.equal(judged.value, 'left');
    held.open();
    assert.ok(await last, 'the room of those who left was never taken');
    assert.equal(disk.asked, 1, 'the question of the one who left serves the next');
  });

  test('take no place in the queue any more once they left', async () => {
    const held = heldDisk();
    const gone = new AbortController();
    const requests = Array.from({ length: ADMISSIONS_AT_ONCE }, () =>
      fitsNow({ ...requestOf(null, 1), signal: gone.signal }).catch(() => 'left'),
    );
    gone.abort(new Error('left'));
    assert.deepEqual(new Set(await Promise.all(requests)), new Set(['left']));
    const next = fits(1);
    held.open();
    assert.equal(await next, true);
  });

  test('share the outcome of a disk that does not answer: one question, one wait', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const held = heldDisk();
      const all = Array.from({ length: 20 }, () => outcomeOf(fits(1)));
      await settle();
      mock.timers.tick(DISK_ANSWERS_MS - 1);
      await settle();
      assert.ok(all.every(({ value }) => value === null));
      mock.timers.tick(1);
      await settle();
      assert.ok(all.every(({ value }) => value === false));
      assert.equal(await fits(1), false, 'nor is it waited for again');
      assert.equal(disk.asked, 1);
      held.open();
      await settle();
      assert.equal(await fits(100), true, 'it is asked again once it answered');
      assert.equal(disk.asked, 2);
    } finally {
      mock.timers.reset();
    }
  });

  test('one who comes later has no more time than the question has left, however many left before', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      disk = new Disk(100);
      const free = new Promise(() => {});
      let handlers = 0;
      const { then } = free;
      free.then = (...args) => ((handlers += 1), then.apply(free, args));
      const request = { ...requestOf(null, 1), freeBytes: () => free };
      for (let second = 0; second < 9; second += 1) {
        const gone = new AbortController();
        const left = fitsNow({ ...request, signal: gone.signal }).catch((error) => error.message);
        await settle();
        mock.timers.tick(1000);
        gone.abort(new Error('left'));
        assert.equal(await left, 'left');
      }
      assert.equal(handlers, 1, 'nobody who left has a handler there');
      const last = outcomeOf(fitsNow(request));
      await settle();
      mock.timers.tick(DISK_ANSWERS_MS - 9000 - 1);
      await settle();
      assert.equal(last.value, null);
      mock.timers.tick(1);
      await settle();
      assert.equal(last.value, false);
    } finally {
      mock.timers.reset();
    }
  });

  test('a silent disk does not keep those of another one', async () => {
    const silent = heldDisk();
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const first = fits(1);
      await settle();
      mock.timers.tick(DISK_ANSWERS_MS);
      assert.equal(await first, false);
      disk = new Disk(100, 'another');
      assert.equal(await fits(100), true);
    } finally {
      mock.timers.reset();
      silent.open();
    }
  });

  test('a late answer that is used for the next one has the bytes written since taken off', async () => {
    disk = new Disk(100);
    assert.ok(await reserve('first', 60));
    const part = partOf('first', 60);
    const again = gate();
    disk.after = () => again.opened;
    const gone = new AbortController();
    const left = fitsNow({ ...requestOf(null, 1), signal: gone.signal }).catch(() => 'left');
    await settle();
    part.write(60);
    gone.abort(new Error('left'));
    assert.equal(await left, 'left');
    const next = fits(41);
    again.open();
    assert.equal(await next, false);
  });
});

/** What another upload, which has 60 reserved, may do while the disk is asked, and what is then really free. */
const MEANWHILE = {
  'writes its part': (part) => part.write(60),
  'writes half of it': (part) => part.write(30),
  'removes what it wrote': (part) => part.remove(),
  'removes it and writes it again': (part) => {
    part.remove();
    partOf('first', 60, 'b.tmp').write(60);
  },
  'removes it, writes it again and removes that too': (part) => {
    part.remove();
    const next = partOf('first', 60, 'b.tmp');
    next.write(60);
    next.remove();
  },
  ends: (part) => {
    part.remove();
    endReservation(dirOf('first'));
  },
};

describe('while the disk is asked, another upload', () => {
  for (const [name, does] of Object.entries(MEANWHILE)) {
    for (const side of ['before', 'after']) {
      const isWriting = name.startsWith('writes');
      for (const already of isWriting ? [0] : [0, 60]) {
        const when = `${side} the number is read, with ${already} written by then`;
        test(`${name}, ${when}: never more room than there is`, async () => {
          disk = new Disk(100);
          assert.ok(await reserve('first', 60));
          const part = partOf('first', 60);
          part.write(already);
          disk[side] = async () => {
            disk[side] = async () => {};
            does(part);
          };
          for (let bytes = 100; bytes > 0; bytes -= 1) {
            if (!(await fits(bytes))) continue;
            const promised = Math.max(0, name === 'ends' ? 0 : 60 - ledger.onDiskIn(dirOf('first')));
            assert.ok(bytes <= disk.free - promised, `${bytes} given of ${disk.free} with ${promised} promised`);
            break;
          }
        });
      }
    }
  }

  test('writes its stored copy: those bytes are not taken for free ones', async () => {
    disk = new Disk(100);
    const hold = await reserve('first', 0, 60);
    hold.copyBegins();
    disk.after = async () => {
      disk.after = async () => {};
      disk.free -= 60;
      hold.copyWrote(60);
    };
    assert.equal(await fits(41), false);
    assert.equal(await fits(40), true);
  });
});

describe('the stored copy', () => {
  test('is reserved until the store says that its bytes are written', async () => {
    disk = new Disk(100);
    const hold = await reserve('first', 0, 50);
    hold.copyBegins();
    assert.equal(await fits(51), false);
    disk.free -= 20;
    assert.equal(await fits(31), false, 'taken by the disk, not told yet: counted twice');
    hold.copyWrote(20);
    assert.equal(await fits(50), true);
    assert.equal(await fits(51), false);
  });

  test('is reserved whole again when it is tried again', async () => {
    disk = new Disk(100);
    const hold = await reserve('a', 0, 60);
    hold.copyBegins();
    hold.copyWrote(60);
    assert.equal(await fits(41), true);
    hold.copyBegins();
    assert.equal(await fits(41), false);
  });
});

describe('the life of a reservation', () => {
  test('one that is held never lapses; one that is idle does', async () => {
    disk = new Disk(100);
    const hold = await reserve('a', 60);
    const later = clock + 1_000_000;
    assert.equal(await reserve('b', 60, 0, later), null);
    hold.release(later);
    assert.equal(await reserve('b', 60, 0, later - 1), null, 'its time begins when it is let go');
    assert.ok(await reserve('b', 60, 0, later));
    assert.equal(await reserve('a', 60, 0, later), null, 'it has none any more');
  });

  test('requests of one session share one, which lives until the last lets go', async () => {
    disk = new Disk(100);
    const first = await reserve('a', 60);
    const second = await reserve('a', 60);
    first.release(clock);
    first.release(clock);
    assert.equal(await reserve('b', 60, 0, clock + 1), null);
    second.release(clock);
    assert.ok(await reserve('b', 60, 0, clock + 1));
  });

  test('an ended session gives its parts back at once and its copy when that is done', async () => {
    disk = new Disk(100);
    const hold = await reserve('a', 40, 40);
    endReservation(dirOf('a'));
    assert.equal(await fits(61), false, 'its copy is still on its way');
    assert.equal(await fits(60), true);
    hold.release(clock);
    assert.equal(await fits(100), true);
  });
});
