// When a server checks, what it keeps, and what turns the check off. The clock is the test's.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

import { CHECKS_BY_DEFAULT, NO_UPDATES, isCheckOn, startEngineUpdates } from '../../dist/engine-updates/index.js';
import { FeedFailure } from '../../dist/engine-updates/request.js';
import { feedOf, release } from './helpers.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = Date.parse('2027-01-20T00:00:00.000Z');
const MANAGED = { FOLIWAKE_IMAGE: 'ghcr.io/foliwake/foliwake:latest', FOLIWAKE_INSTANCE: 'main-site' };
const FEED = JSON.stringify(feedOf([release('9.9.0', 60), release('9.8.0', 40)]));

let updates;
let answers;
let asked;
let lines;

/** Starts the check; each request takes the next of `answers`, and an Error among them is thrown. */
function start(more = {}) {
  updates = startEngineUpdates({
    log: (line) => lines.push(line),
    env: MANAGED,
    dataDir: null,
    identity: { position: 40, version: 'unreleased (0123abc)' },
    random: () => 0,
    request: async ({ signal }) => {
      asked.push({ at: Date.now() - START, signal });
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (next instanceof Error) throw next;
      return next;
    },
    ...more,
  });
}

async function pass(ms) {
  mock.timers.tick(ms);
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  [answers, asked, lines] = [[FEED], [], []];
});
afterEach(() => {
  updates?.stop();
  mock.timers.reset();
});

describe('when it asks', () => {
  test('10 to 60 minutes after the start, then once a day', async () => {
    start();
    assert.deepEqual(updates.view(), { check: { state: 'waiting' }, notice: null });
    await pass(10 * MINUTE - 1);
    assert.equal(asked.length, 0);
    await pass(1);
    for (let day = 0; day < 2; day++) await pass(DAY);
    assert.deepEqual(
      asked.map(({ at }) => at),
      [0, 1, 2].map((day) => 10 * MINUTE + day * DAY),
    );
    updates.stop();

    asked = [];
    start({ random: () => 1 });
    await pass(60 * MINUTE - 1);
    assert.equal(asked.length, 0);
    await pass(1);
    assert.equal(asked.length, 1);
  });

  test('never when it is turned off', async () => {
    for (const value of ['1', 'true', 'yes']) {
      start({ env: { ...MANAGED, FOLIWAKE_NO_UPDATE_CHECK: value } });
      await pass(3 * DAY);
      assert.deepEqual([asked, updates.view()], [[], { check: { state: 'off' }, notice: null }], value);
    }
  });

  test('the one default decides when nothing is set; 0 asks for the check', () => {
    assert.equal(isCheckOn({}), CHECKS_BY_DEFAULT);
    assert.equal(isCheckOn({ FOLIWAKE_NO_UPDATE_CHECK: '' }), CHECKS_BY_DEFAULT);
    assert.equal(isCheckOn({ FOLIWAKE_NO_UPDATE_CHECK: '0' }), true);
  });

  test('a stop ends the request that runs and starts no other, without a word', async () => {
    let end;
    start({
      request: ({ signal }) => {
        asked.push(signal);
        return new Promise((resolve, reject) => {
          end = () => reject(new FeedFailure('no connection'));
          signal.addEventListener('abort', end);
        });
      },
    });
    await pass(10 * MINUTE);
    updates.stop();
    assert.equal(asked[0].aborted, true);
    await pass(3 * DAY);
    assert.deepEqual([asked.length, lines], [1, []]);
  });
});

describe('what it keeps', () => {
  const at = (ms) => new Date(START + ms).toISOString();

  test('a release: the notice, and when it was checked', async () => {
    start();
    await pass(10 * MINUTE);
    const { check, notice } = updates.view();
    assert.deepEqual(check, { state: 'checked', at: at(10 * MINUTE) });
    assert.equal(notice.newest.number, '9.9.0');
    assert.deepEqual(notice.advice, { kind: 'update', command: 'foliwake docker update main-site' });
  });

  test('no release yet is a check that worked: no notice, no line in the log', async () => {
    answers = [null];
    start();
    await pass(10 * MINUTE + DAY);
    assert.deepEqual(updates.view(), { check: { state: 'checked', at: at(10 * MINUTE + DAY) }, notice: null });
    assert.deepEqual(lines, []);
  });

  test('a failure keeps the last answer, says so once in the log, and names no address', async () => {
    answers = [FEED, new FeedFailure('no connection')];
    start();
    await pass(10 * MINUTE);
    await pass(DAY);
    await pass(DAY);
    const { check, notice } = updates.view();
    assert.deepEqual(check, { state: 'failed', since: at(10 * MINUTE + DAY), isOutdated: false });
    assert.equal(notice.asOf, at(10 * MINUTE));
    assert.equal(notice.newest.number, '9.9.0');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^The check for a newer engine failed \(no connection\)\./);
    answers = [new TypeError('secret https://example.com')];
    updates.stop();
    start();
    await pass(10 * MINUTE);
    assert.doesNotMatch(lines[1], /secret|https/);
  });

  test('a wrong or an older list, or none any more, changes nothing', async () => {
    const older = JSON.stringify(feedOf([release('9.8.0', 40)]));
    for (const next of ['{}', older, null]) {
      answers = [FEED, next];
      start();
      await pass(10 * MINUTE);
      await pass(DAY);
      const { check, notice } = updates.view();
      assert.deepEqual([check.state, notice.newest.number], ['failed', '9.9.0'], String(next));
      updates.stop();
    }
  });

  test('an answer that nothing confirmed for 14 days is forgotten; the next one counts again', async () => {
    answers = [FEED, new FeedFailure('no connection')];
    start();
    await pass(10 * MINUTE);
    for (let day = 0; day < 14; day++) await pass(DAY);
    assert.notEqual(updates.view().notice, null);
    await pass(1);
    const { check, notice } = updates.view();
    assert.deepEqual([notice, check.isOutdated], [null, true]);
    answers = [FEED];
    await pass(DAY);
    assert.deepEqual([updates.view().check.state, updates.view().notice.newest.number], ['checked', '9.9.0']);
  });
});

describe('over a restart', () => {
  let dataDir;
  beforeEach(() => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-engine-updates-'));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  test('a server that starts again and again asks once a day, also when the request ended with it', async () => {
    for (let run = 0; run < 30; run++) {
      start({ dataDir, request: async () => (asked.push(Date.now() - START), new Promise(() => {})) });
      for (let minute = 0; minute < 61; minute++) await pass(MINUTE);
      updates.stop();
    }
    assert.deepEqual([asked.length, asked[0]], [2, 10 * MINUTE]);
    assert.ok(asked[1] - asked[0] >= DAY);
  });

  test('what was found stays: the notice, since when it fails, and what the next list may say', async () => {
    answers = [FEED, new FeedFailure('no connection')];
    start({ dataDir });
    await pass(10 * MINUTE);
    await pass(DAY);
    const before = updates.view();
    updates.stop();
    answers = ['{}'];
    start({ dataDir });
    assert.deepEqual(updates.view(), before);
    assert.deepEqual([before.check.state, before.notice.newest.number], ['failed', '9.9.0']);
    await pass(2 * DAY);
    assert.equal(lines.length, 1, 'the same failure is said once');
  });

  test('a file that is damaged, of a wrong clock, or cannot be written does no harm', async () => {
    const file = path.join(dataDir, '.engine-updates.json');
    const future = new Date(START + 30 * DAY).toISOString();
    const memory = { version: 1, attemptedAt: future, confirmedAt: null, failedSince: null, feed: null };
    for (const text of [
      '{',
      '{}',
      JSON.stringify(memory),
      JSON.stringify({ ...memory, attemptedAt: null, feed: '{}' }),
    ]) {
      writeFileSync(file, text);
      start({ dataDir });
      assert.deepEqual(updates.view().check, { state: 'waiting' }, text);
      updates.stop();
    }
    start({ dataDir: path.join(dataDir, 'missing') });
    await pass(10 * MINUTE);
    assert.equal(updates.view().check.state, 'checked');
  });
});

test('"no release yet" is wrong for an engine that is a release or was built after one', async () => {
  answers = [null];
  for (const version of ['9.8.0', '9.8.0 + 2 commits (0123abc)']) {
    start({ identity: { position: 40, version } });
    await pass(10 * MINUTE);
    assert.equal(updates.view().check.state, 'failed', version);
    updates.stop();
  }
});

test('a process without a check says that it has none', () => {
  assert.deepEqual(NO_UPDATES.view(), { check: { state: 'none' }, notice: null });
});
