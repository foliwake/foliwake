// The one loop that sends a file from a store to a client (src/http/stream-answer.ts transfer) under the one watch of
// its waits (src/shared/idle-watch.ts), on a clock the tests move: whoever stalls, wherever, and a client that leaves
// in any of these moments end the work, and the place it had is free again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

import { OriginalUnavailable, storedPieces } from '../../dist/catalog/index.js';
import { DownloadBound } from '../../dist/http/download-bound.js';
import { transfer } from '../../dist/http/stream-answer.js';
import { ClientGone } from '../../dist/shared/gone-signal.js';
import { IdleWatch } from '../../dist/shared/idle-watch.js';

const IDLE = 30_000;
const PIECES = ['one ', 'two ', 'three'];
const never = () => new Promise(() => {});

/** Lets everything that can go on without the clock go on. */
const settle = async () => {
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
afterEach(() => mock.timers.reset());

/** One transfer; `waits`: by the name of a step, what it waits for before it goes on. */
function sending(waits = {}, others = new DownloadBound(1)) {
  const at = (step) => {
    seen.steps.push(step);
    return waits[step]?.();
  };
  const gone = new AbortController();
  const seen = { steps: [], sent: [], isLetGo: false, others, leave: () => gone.abort(new ClientGone()) };
  let n = 0;
  const stream = () =>
    new ReadableStream(
      {
        async pull(controller) {
          await at(`read ${n}`);
          if (n === PIECES.length) return controller.close();
          controller.enqueue(Buffer.from(PIECES[n]));
          n += 1;
        },
        cancel: () => void (seen.isLetGo = true),
      },
      { highWaterMark: 0 },
    );
  const source = (hold) => ({
    async admit() {
      await at('size');
      hold(1);
    },
    async open(reading) {
      await at('open');
      return { headers: {}, pieces: storedPieces(stream(), reading) };
    },
  });
  const sink = {
    begin: () => seen.steps.push('begin'),
    async write(slice) {
      await at(`write ${seen.sent.length}`);
      seen.sent.push(Buffer.from(slice).toString());
    },
    end: async () => at('end'),
  };
  const work = others.run((hold) => transfer(source(hold), sink, new IdleWatch(gone.signal, IDLE)));
  seen.outcome = null;
  seen.ended = work.then(
    () => (seen.outcome = 'sent'),
    (error) => (seen.outcome = error),
  );
  return seen;
}

/** Whether the one place there is can be had. */
const isFree = (others) =>
  others
    .run(async (hold) => hold(128 * 1024 * 1024))
    .then(
      () => true,
      () => false,
    );

const STORE_STEPS = ['size', 'open', 'read 0', 'read 1', 'read 3'];
const CLIENT_STEPS = ['write 0', 'write 2', 'end'];

test('a file is sent whole, one step after the other', async () => {
  const seen = sending();
  await seen.ended;
  assert.equal(seen.outcome, 'sent');
  assert.equal(seen.sent.join(''), PIECES.join(''));
  assert.deepEqual(seen.steps.slice(0, 5), ['size', 'open', 'read 0', 'begin', 'write 0']);
  assert.ok(await isFree(seen.others));
});

describe('a side that stalls', () => {
  for (const step of [...STORE_STEPS, ...CLIENT_STEPS]) {
    const isStore = STORE_STEPS.includes(step);
    test(`${isStore ? 'the store' : 'the client'} at "${step}": over after the idle time, not before`, async () => {
      const seen = sending({ [step]: never });
      await settle();
      assert.equal(seen.steps.at(-1), step);
      mock.timers.tick(IDLE - 1);
      await settle();
      assert.equal(seen.outcome, null);
      assert.equal(await isFree(seen.others), false);
      mock.timers.tick(1);
      await seen.ended;
      if (isStore) assert.ok(seen.outcome instanceof OriginalUnavailable && seen.outcome.why === 'unread');
      else assert.ok(seen.outcome instanceof ClientGone);
      assert.ok(await isFree(seen.others));
    });
  }
});

describe('a client that leaves', () => {
  for (const step of [...STORE_STEPS, ...CLIENT_STEPS]) {
    test(`while "${step}" is waited for: over at once`, async () => {
      const seen = sending({ [step]: never });
      await settle();
      seen.leave();
      await seen.ended;
      assert.ok(seen.outcome instanceof ClientGone);
      assert.ok(await isFree(seen.others));
    });
  }
});

describe('a side that is slow and moves', () => {
  test('has the idle time anew for every step', async () => {
    const opened = [];
    const slow = () => new Promise((resolve) => opened.push(resolve));
    const steps = [...STORE_STEPS, 'read 2', ...CLIENT_STEPS, 'write 1'];
    const seen = sending(Object.fromEntries(steps.map((step) => [step, slow])));
    for (let i = 0; i < steps.length; i += 1) {
      await settle();
      mock.timers.tick(IDLE - 1);
      await settle();
      assert.equal(seen.outcome, null, seen.steps.at(-1));
      opened.shift()();
    }
    await seen.ended;
    assert.equal(seen.outcome, 'sent');
  });

  test('a read that brings something begins the time anew, though no piece is passed on yet', async () => {
    const watch = new IdleWatch(new AbortController().signal, IDLE);
    let outcome = null;
    const work = watch.during(never, () => new Error('late')).catch((error) => (outcome = error.message));
    for (let i = 0; i < 5; i += 1) {
      mock.timers.tick(IDLE - 1);
      watch.moved();
    }
    await settle();
    assert.equal(outcome, null);
    mock.timers.tick(IDLE);
    await work;
    assert.equal(outcome, 'late');
  });

  test('empty pieces are no progress', async () => {
    let give;
    const stream = new ReadableStream({ start: (controller) => (give = controller) });
    const watch = new IdleWatch(new AbortController().signal, IDLE);
    const pieces = storedPieces(stream, watch);
    const reading = watch.during(
      () => pieces.next(),
      () => new Error('late'),
    );
    const ended = assert.rejects(reading, /late/);
    await settle();
    mock.timers.tick(IDLE - 1);
    give.enqueue(new Uint8Array(0));
    await settle();
    mock.timers.tick(1);
    await ended;
  });
});

describe('what comes too late', () => {
  test('a size that is told after the work was given up holds nothing', async () => {
    let tell;
    const seen = sending({ size: () => new Promise((resolve) => (tell = resolve)) });
    await settle();
    mock.timers.tick(IDLE);
    await seen.ended;
    tell();
    await settle();
    assert.ok(await isFree(seen.others));
    assert.deepEqual(seen.steps, ['size']);
  });

  test('a file that is opened after the work was given up is let go', async () => {
    let open;
    const seen = sending({ open: () => new Promise((resolve) => (open = resolve)) });
    await settle();
    mock.timers.tick(IDLE);
    await seen.ended;
    open();
    await settle();
    assert.ok(seen.isLetGo);
    assert.deepEqual(seen.steps, ['size', 'open']);
  });
});

test('two waits at once are a mistake of the caller', async () => {
  const watch = new IdleWatch(new AbortController().signal, IDLE);
  const late = () => new Error('late');
  void watch.during(never, late).catch(() => {});
  await assert.rejects(watch.during(never, late), /two waits/);
});
