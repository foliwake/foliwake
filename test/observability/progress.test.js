// Progress of a long operation (src/observability/progress.ts): one tracker feeds the operation's row
// (steps at once, "N of M" at most every 500 ms) and the progress log lines (steps, "N of M" at most
// every 5 s, a heartbeat after 30 s without a line, the wait for a lock). An injected clock drives time.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { withFileLock } from '../../dist/shared/file-lock.js';
import { configureLogging } from '../../dist/observability/logging.js';
import { ProgressTracker, progress, progressStep, progressWaiting } from '../../dist/observability/progress.js';
import { count, withTimings } from '../../dist/observability/timings.js';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

after(() => configureLogging());

function fakeClock() {
  let now = 0;
  const timers = [];
  return {
    now: () => now,
    every(ms, fn) {
      const timer = { ms, fn, next: now + ms, on: true };
      timers.push(timer);
      return () => (timer.on = false);
    },
    /** Moves time on by `ms`, firing the timers that come due. */
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.on && t.next <= until).sort((a, b) => a.next - b.next)[0];
        if (!due) break;
        now = due.next;
        due.next += due.ms;
        due.fn();
      }
      now = until;
    },
  };
}

function tracked(options = {}) {
  const lines = [];
  configureLogging({ format: 'json', write: (line) => lines.push(JSON.parse(line)) });
  const row = { stages: [], steps: [] };
  const clock = fakeClock();
  const tracker = new ProgressTracker({ name: 'code deploy', steps: ['prepare', 'build', 'release'], clock, row: { stage: (text) => row.stages.push(text), steps: (steps) => row.steps.push(steps) }, ...options });
  return { tracker, lines, row, clock, messages: () => lines.map((line) => line.message) };
}

test('outside a tracked operation progress does nothing and says nothing', async () => {
  const lines = [];
  configureLogging({ format: 'json', write: (line) => lines.push(line) });
  progress({ step: 'build', done: 1, total: 3 });
  progressWaiting('a lock', 1000);
  assert.equal(await progressStep('build', async () => 7), 7);
  assert.deepEqual(lines, []);
});

test('steps go to the row at once and to the log in order; a step that throws is failed', async () => {
  const { tracker, row, lines, messages } = tracked();
  await assert.rejects(tracker.run(async () => {
    await progressStep('prepare', async () => {});
    await progressStep('build', async () => {
      throw new Error('boom');
    });
  }), /boom/);
  assert.deepEqual(row.steps[0].map((s) => s.state), ['pending', 'pending', 'pending']);
  assert.deepEqual(row.steps.at(-1), [{ name: 'prepare', state: 'succeeded' }, { name: 'build', state: 'failed' }, { name: 'release', state: 'pending' }]);
  assert.deepEqual(row.stages, ['prepare', 'build']);
  assert.deepEqual(messages(), ['[code deploy] prepare: started', '[code deploy] prepare: done in 0 s', '[code deploy] build: started', '[code deploy] build: failed after 0 s']);
  assert.equal(lines[0].logger, 'foliwake.progress');
  assert.deepEqual(lines[0].properties, { name: 'code deploy', event: 'step', step: 'prepare', state: 'running' });
  assert.deepEqual(tracker.steps().map((s) => s.state), ['succeeded', 'failed', 'pending']);
});

test('"N of M": the row at most every 500 ms, a line at most every 5 s, the last one always; store requests of the step', async () => {
  const { tracker, row, lines, clock } = tracked();
  await withTimings('demo', () => tracker.run(() => progressStep('build', async () => {
    count('store.requests', 4); // inside the step: counted for it
    for (let done = 1; done <= 100; done++) {
      clock.advance(100);
      count('store.requests', 2);
      progress({ step: 'build', done, total: 100, unit: 'pages' });
    }
    progress({ step: 'other', done: 1, total: 1 }); // not the running step: not shown
  })), () => {});
  const stages = row.stages.filter((s) => s.includes(' of '));
  assert.equal(stages.length, 21, stages.join('\n')); // the first, then every 500 ms of 10 s, the last
  assert.equal(stages.at(-1), 'build: 100 of 100 pages');
  const counted = lines.filter((line) => line.properties.event === 'progress');
  assert.deepEqual(counted.map((line) => line.properties.done), [50, 100]);
  assert.equal(counted.at(-1).message, '[code deploy] build: 100 of 100 pages, 204 store requests');
  const done = lines.at(-1);
  assert.equal(done.message, '[code deploy] build: done in 10 s, 204 store requests');
  assert.equal(done.properties.requests, 204);
});

test('a heartbeat after 30 s without a line, again every 30 s while nothing moves', async () => {
  const { tracker, clock, messages } = tracked();
  let release;
  const running = tracker.run(() => progressStep('build', () => {
    progress({ step: 'build', done: 3, total: 10, unit: 'pages' });
    return new Promise((resolve) => (release = resolve));
  }));
  await new Promise((resolve) => setImmediate(resolve));
  clock.advance(29_000);
  assert.equal(messages().filter((m) => m.includes('still')).length, 0);
  clock.advance(1_000);
  clock.advance(30_000);
  release();
  await running;
  const beats = messages().filter((m) => m.includes('still'));
  assert.deepEqual(beats, ['[code deploy] build: still running after 30 s: 3 of 10 pages', '[code deploy] build: still running after 60 s: 3 of 10 pages']);
});

test('a wait is said at once, in the row and the log, with a heartbeat while it lasts; the next step ends it', async () => {
  const { tracker, clock, row, messages } = tracked();
  let release;
  const running = tracker.run(async () => {
    progressWaiting('another deploy of this site', 10 * 60 * 1000);
    await new Promise((resolve) => (release = resolve));
    await progressStep('prepare', async () => {});
  });
  await new Promise((resolve) => setImmediate(resolve));
  clock.advance(31_000);
  release();
  await running;
  assert.equal(row.stages[0], 'waiting for another deploy of this site (up to 10 min)');
  assert.deepEqual(messages().slice(0, 3), ['[code deploy] waiting for another deploy of this site (up to 10 min)', '[code deploy] still waiting for another deploy of this site after 30 s', '[code deploy] prepare: started']);
});

test('withFileLock says once that it waits for a lock another writer holds', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-lock-'));
  try {
    const lock = path.join(dir, 'x.lock');
    let waits = 0;
    let free;
    const holder = withFileLock(lock, () => new Promise((resolve) => (free = resolve)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const waiter = withFileLock(lock, async () => 'mine', { waitMs: 5000, onWait: () => (waits += 1) });
    await new Promise((resolve) => setTimeout(resolve, 200));
    free();
    await holder;
    assert.equal(await waiter, 'mine');
    assert.equal(waits, 1);
    assert.equal(await withFileLock(lock, async () => 'free', { onWait: () => (waits += 1) }), 'free');
    assert.equal(waits, 1, 'a free lock is not waited for');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
