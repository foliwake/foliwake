// When a server checks, what it keeps, and what turns the check off. The clock is the test's.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
let dataDir;

const folders = [];
function newFolder() {
  folders.push(mkdtempSync(path.join(os.tmpdir(), 'foliwake-engine-updates-')));
  return folders.at(-1);
}

/** Starts the check; each request takes the next of `answers`, and an Error among them is thrown. */
function start(more = {}) {
  updates = startEngineUpdates({
    log: (line) => lines.push(line),
    env: MANAGED,
    dataDir,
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
  dataDir = newFolder();
});
afterEach(() => {
  updates?.stop();
  mock.timers.reset();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('when it asks', () => {
  test('10 to 60 minutes after the start, then once a day', async () => {
    start();
    assert.deepEqual(updates.view(), { status: { state: 'unknown', since: null }, notice: null });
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
    start({ random: () => 1, dataDir: newFolder() });
    await pass(60 * MINUTE - 1);
    assert.equal(asked.length, 0);
    await pass(1);
    assert.equal(asked.length, 1);
  });

  test('never when it is turned off', async () => {
    for (const value of ['1', 'true', 'yes']) {
      start({ env: { ...MANAGED, FOLIWAKE_NO_UPDATE_CHECK: value } });
      await pass(3 * DAY);
      assert.deepEqual([asked, updates.view()], [[], { status: { state: 'off' }, notice: null }], value);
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

const at = (ms) => new Date(START + ms).toISOString();
const failure = new FeedFailure('no connection');
/** The state, its time and the newest release that the notice names. */
function said() {
  const { status, notice } = updates.view();
  return [status.state, status.asOf ?? status.since, notice?.newest.number];
}

describe('what it says', () => {
  test('news, no news, and no release yet, each as of the answer', async () => {
    start();
    await pass(10 * MINUTE);
    assert.deepEqual(said(), ['known', at(10 * MINUTE), '9.9.0']);
    assert.deepEqual(updates.view().notice.advice, { kind: 'update', command: 'foliwake docker update main-site' });
    updates.stop();
    for (const [answer, position] of [
      [FEED, 60],
      [null, 40],
    ]) {
      answers = [answer];
      start({ dataDir: newFolder(), identity: { position, version: 'unreleased (0123abc)' } });
      await pass(10 * MINUTE);
      const [state, , newest] = said();
      assert.deepEqual([state, newest, lines], ['known', undefined, []]);
      updates.stop();
    }
  });

  test('a failure keeps the last answer and its date, is said once in the log, and names no address', async () => {
    answers = [FEED, failure, new TypeError('secret https://example.com')];
    start();
    await pass(10 * MINUTE);
    for (let day = 0; day < 3; day++) await pass(DAY);
    assert.deepEqual(said(), ['known', at(10 * MINUTE), '9.9.0']);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^The check for a newer engine failed \(no connection\)\./);
    updates.stop();
    start({ dataDir: newFolder() });
    await pass(10 * MINUTE);
    assert.doesNotMatch(lines[1], /secret|https/);
  });

  test('a right list replaces the one before, whatever it changes; a wrong one and none do not', async () => {
    const other = JSON.stringify(feedOf([release('9.8.9', 45)]));
    for (const [next, expected] of [
      [other, '9.8.9'],
      ['{}', '9.9.0'],
      [null, '9.9.0'],
    ]) {
      answers = [FEED, next];
      start({ dataDir: newFolder() });
      await pass(10 * MINUTE);
      await pass(DAY);
      assert.equal(said()[2], expected, String(next));
      updates.stop();
    }
  });

  test('after 14 days without a good answer nothing is known since then, until the next one', async () => {
    answers = [FEED, failure];
    start();
    await pass(10 * MINUTE);
    for (let day = 0; day < 14; day++) await pass(DAY);
    assert.equal(said()[0], 'known');
    await pass(1);
    assert.deepEqual(said(), ['unknown', at(10 * MINUTE), undefined]);
    answers = [FEED];
    await pass(DAY);
    assert.equal(said()[0], 'known');
  });

  test('"no release yet" is wrong for an engine that is a release or was built after one', async () => {
    answers = [null];
    for (const version of ['9.8.0', '9.8.0 + 2 commits (0123abc)']) {
      start({ dataDir: newFolder(), identity: { position: 40, version } });
      await pass(10 * MINUTE);
      assert.equal(said()[0], 'unknown', version);
      updates.stop();
    }
  });
});

describe('the file in the data folder', () => {
  const fileIn = (folder) => path.join(folder, '.engine-updates.json');
  const asksIn = async (ms) => {
    const before = asked.length;
    await pass(ms);
    return asked.length - before;
  };

  test('a server that starts again and again asks once a day, also when the request ended with it', async () => {
    for (let run = 0; run < 30; run++) {
      start({ request: async () => (asked.push(Date.now() - START), new Promise(() => {})) });
      for (let minute = 0; minute < 61; minute++) await pass(MINUTE);
      updates.stop();
    }
    assert.deepEqual([asked.length, asked[0]], [2, 10 * MINUTE]);
    assert.ok(asked[1] - asked[0] >= DAY);
  });

  test('a restart keeps the answer; one that is too old is said to be so, not left out', async () => {
    start();
    await pass(10 * MINUTE);
    updates.stop();
    start();
    assert.deepEqual(said(), ['known', at(10 * MINUTE), '9.9.0']);
    updates.stop();
    mock.timers.tick(15 * DAY);
    start();
    assert.deepEqual(said(), ['unknown', at(10 * MINUTE), undefined]);
  });

  test('a damaged answer does not lose the time of the request; a file that is not ours is nothing', async () => {
    writeFileSync(
      fileIn(dataDir),
      JSON.stringify({ askedAt: START - MINUTE, answer: { at: START, feed: { version: 1 } } }),
    );
    start();
    assert.equal(said()[0], 'unknown');
    assert.equal(await asksIn(DAY - 2 * MINUTE), 0);
    assert.equal(await asksIn(MINUTE), 1);
    updates.stop();
    const future = JSON.stringify({ askedAt: START + 30 * DAY, answer: null });
    for (const text of ['{', '[]', 'null', future, `"${'x'.repeat(300 * 1024)}"`]) {
      dataDir = newFolder();
      writeFileSync(fileIn(dataDir), text);
      start();
      assert.equal(await asksIn(10 * MINUTE), 1, text.slice(0, 40));
      updates.stop();
    }
  });

  const CANNOT_WRITE = /^The check for a newer engine cannot write \.engine-updates\.json in the data folder\./;
  const CLEAN = JSON.stringify(feedOf([release('9.8.0', 40)]));
  /** Answers with `text`, and from then on nothing can be written: the folder is away until `back` is called. */
  const answerWithoutFolder = (text) => async () => {
    asked.push({ at: Date.now() - START });
    folders.push(`${dataDir}-away`);
    renameSync(dataDir, `${dataDir}-away`);
    return text;
  };
  const back = () => renameSync(`${dataDir}-away`, dataDir);

  test('that cannot be written: one request per start and one a day, and the log says so once', async () => {
    dataDir = path.join(dataDir, 'missing');
    for (let run = 1; run <= 2; run++) {
      start();
      assert.equal(said()[0], 'unknown');
      assert.equal(await asksIn(10 * MINUTE), 1);
      for (let day = 0; day < 3; day++) assert.equal(await asksIn(DAY), 1);
      assert.equal(said()[0], 'known');
      assert.equal(lines.length, run);
      assert.match(lines.at(-1), CANNOT_WRITE);
      updates.stop();
    }
  });

  test('that can be written again takes all that is known, and the next trouble is said again', async () => {
    dataDir = path.join(dataDir, 'late');
    start();
    await pass(10 * MINUTE);
    mkdirSync(dataDir);
    assert.equal(await asksIn(DAY), 1);
    assert.equal(lines.length, 1);
    rmSync(dataDir, { recursive: true });
    assert.equal(await asksIn(DAY), 1);
    assert.equal(lines.length, 2);
  });

  test('an answer that could not be kept: a restart does not repeat that there is no newer release', async () => {
    answers = [CLEAN];
    start();
    await pass(10 * MINUTE);
    assert.deepEqual(said(), ['known', at(10 * MINUTE), undefined]);
    updates.stop();

    start({ request: answerWithoutFolder(FEED) });
    await pass(DAY);
    assert.equal(said()[2], '9.9.0', 'the server that runs knows it');
    assert.equal(lines.length, 1);
    assert.match(lines[0], CANNOT_WRITE);
    updates.stop();
    back();

    answers = [failure, FEED];
    start();
    assert.deepEqual(said(), ['unknown', at(10 * MINUTE), undefined]);
    assert.equal(await asksIn(DAY - MINUTE), 0);
    assert.equal(await asksIn(MINUTE), 1);
    assert.deepEqual(said(), ['unknown', at(10 * MINUTE), undefined], 'a failure does not bring it back');
    await pass(DAY);
    assert.equal(said()[2], '9.9.0');
  });

  test('a request that was cut off takes no known release away, and a failed one changes nothing', async () => {
    start();
    await pass(10 * MINUTE);
    updates.stop();
    const kept = JSON.parse(readFileSync(fileIn(dataDir), 'utf8'));
    writeFileSync(fileIn(dataDir), JSON.stringify({ ...kept, isUnfinished: true }));
    start();
    assert.deepEqual(said(), ['known', at(10 * MINUTE), '9.9.0']);
    updates.stop();

    dataDir = newFolder();
    answers = [CLEAN, failure];
    start();
    await pass(10 * MINUTE);
    const before = said();
    await pass(DAY);
    updates.stop();
    start();
    assert.equal(before[0], 'known');
    assert.deepEqual(said(), before);
  });

  test('a request that could not be noted is noted with its answer', async () => {
    dataDir = path.join(dataDir, 'late');
    start({
      request: async () => {
        mkdirSync(dataDir);
        return FEED;
      },
    });
    await pass(10 * MINUTE);
    updates.stop();
    start();
    assert.equal(said()[2], '9.9.0');
    assert.equal(await asksIn(DAY - MINUTE), 0);
    assert.equal(await asksIn(MINUTE), 1);
  });

  test('of two servers: one asks for both, and the failure of one loses nothing of the other', async () => {
    start({ random: () => 0.5 });
    const second = updates;
    start();
    const first = updates;
    await pass(10 * MINUTE);
    await pass(50 * MINUTE);
    assert.equal(asked.length, 1);
    assert.equal(second.view().notice.newest.number, '9.9.0');
    answers = [failure];
    await pass(DAY);
    assert.equal(asked.length, 2);
    for (const each of [first, second]) {
      assert.equal(each.view().notice.newest.number, '9.9.0');
      each.stop();
    }
  });
});

test('a process without a check says that it has none', () => {
  assert.deepEqual(NO_UPDATES.view(), { status: { state: 'none' }, notice: null });
});
