// Which older engine a release is tested with, and that nothing but a whole run of that test counts.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { BEFORE_THE_FIRST_RELEASE, olderCommit, testOldEngine } from '../../tools/release/old-engine.mjs';

describe('the older commit', () => {
  const history = [BEFORE_THE_FIRST_RELEASE, 'one', 'two', 'three', 'candidate', 'later'];
  const place = { commit: 'candidate', history };
  const page = {};
  const used = (number, commit, more = { page }) => ({ number, tag: { commit }, page: null, ...more });

  test('is the one of the newest release; a number without its page does not count', () => {
    assert.equal(olderCommit([used('9.9.0', 'two'), used('9.8.0', 'one')], place), 'two');
    assert.equal(olderCommit([used('9.9.0', 'two', {}), used('9.8.0', 'one')], place), 'one');
  });

  test('is the one that is written down before the first release, also when a number was given up', () => {
    assert.match(BEFORE_THE_FIRST_RELEASE, /^[0-9a-f]{40}$/);
    assert.equal(olderCommit([], place), BEFORE_THE_FIRST_RELEASE);
    assert.equal(olderCommit([used('9.8.0', 'one', {})], place), BEFORE_THE_FIRST_RELEASE);
  });

  test('is refused when it is the candidate itself, a later commit, not on main, or unknown', () => {
    const refusal = /The engine to go back to \(.*\) is not an older commit of main than candidate/;
    for (const commit of ['candidate', 'later', 'elsewhere']) {
      assert.throws(() => olderCommit([used('9.8.0', commit)], place), refusal, commit);
    }
    assert.throws(() => olderCommit([used('9.8.0', '', { page, tag: null })], place), refusal);
    assert.throws(() => olderCommit([], { commit: 'candidate', history: ['one', 'candidate'] }), refusal);
  });
});

describe('the test with the older engine', () => {
  let folder;
  const folders = {};
  const commits = {};

  /** A repository with one commit; its folder and the commit are kept under `name`. */
  function repository(name) {
    folders[name] = path.join(folder, name);
    const options = { encoding: 'utf8', timeout: 20_000 };
    execFileSync('git', ['init', '--quiet', folders[name]], options);
    const git = (...args) => execFileSync('git', ['-C', folders[name], ...args], options).trim();
    const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
    git(...identity, 'commit', '--quiet', '--allow-empty', '-m', name);
    commits[name] = git('rev-parse', 'HEAD');
  }

  before(() => {
    folder = mkdtempSync(path.join(os.tmpdir(), 'foliwake-old-engine-'));
    repository('candidate');
    repository('older');
  });
  after(() => rmSync(folder, { recursive: true, force: true }));

  const printed = (counts, mark = '#') =>
    Object.entries({ pass: 5, fail: 0, cancelled: 0, skipped: 0, todo: 0, ...counts })
      .map(([name, count]) => `${mark} ${name} ${count}\n`)
      .join('');
  const answer = (output, status = 0) => ({ log: () => {}, run: () => ({ status, output }) });

  test('counts when it ran whole, in either form that node prints', () => {
    const lines = [];
    const run = (...given) => {
      assert.deepEqual(given, [folders.candidate, folders.older]);
      return { status: 0, output: printed() };
    };
    testOldEngine(folders, commits, { log: (line) => lines.push(line), run });
    assert.equal(lines.at(-1), `The engine ${commits.older} works on what ${commits.candidate} writes.`);
    testOldEngine(folders, commits, answer(printed({}, 'ℹ')));
  });

  test('that was skipped, broken off, empty or without counts is refused', () => {
    const notWhole = [{ skipped: 1 }, { cancelled: 1 }, { todo: 1 }, { pass: 0 }, { pass: 1 }].map((counts) =>
      printed(counts),
    );
    for (const output of notWhole) {
      assert.throws(() => testOldEngine(folders, commits, answer(output)), /was skipped, or not run whole/, output);
    }
    const failed = [answer(printed({ fail: 1 }), 1), answer(printed(), 1), answer(printed(), null), answer('')];
    for (const world of failed) assert.throws(() => testOldEngine(folders, commits, world), /does not work on what/);
  });

  test('does not begin with another checkout than the named ones, or with one engine on both sides', () => {
    const world = { log: () => {}, run: () => assert.fail('nothing may run') };
    const wrong = { ...commits, older: 'f'.repeat(40) };
    assert.throws(() => testOldEngine(folders, wrong, world), /The older checkout has [0-9a-f]{40}, not f{40}/);
    const swapped = { candidate: commits.older, older: commits.candidate };
    assert.throws(() => testOldEngine(folders, swapped, world), /The candidate checkout has/);
    const twice = { candidate: folders.older, older: folders.older };
    const same = { candidate: commits.older, older: commits.older };
    assert.throws(() => testOldEngine(twice, same, world), /Both checkouts have [0-9a-f]{40}: that tests nothing/);
  });

  test('is the command that fails without an older engine', () => {
    const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    assert.match(scripts['test:old-engine'], /FOLIWAKE_OLD_ENGINE_REQUIRED=1 .*test\/compat\/reverse-read\.test\.js$/);
  });
});
