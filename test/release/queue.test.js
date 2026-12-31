// One numbered section at a time, through real merges in a Git repository of the test: what the check of a pull request
// refuses, how a maintainer goes on, and that two sections which were merged all the same are released in their order.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { review } from '../../tools/release.mjs';
import { BEFORE_THE_FIRST_RELEASE } from '../../tools/release/old-engine.mjs';
import { Run, Services } from './world.js';

const FIRST = '## 9.8.0 (2027-01-12)\n\n### Security\n\n- A fix.\n';
const SECOND = '## 9.8.1 (2027-01-13)\n\n### Fixed\n\n- Another fix.\n';
const BOTH = '## 9.8.1 (2027-01-13)\n\n### Security\n\n- A fix.\n\n### Fixed\n\n- Another fix.\n';
const EMPTY = '# Changelog\n\n## Unreleased\n';

let services;
let repo;

const git = (...args) => {
  const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
  const options = { cwd: repo, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] };
  return execFileSync('git', [...identity, ...args], options).trim();
};
const changelogPath = () => path.join(repo, 'CHANGELOG.md');

/** A pull request: a branch from main as it is now, with one change of CHANGELOG.md. */
function open(branch, change) {
  git('switch', '--quiet', '-c', branch, 'main');
  writeFileSync(changelogPath(), change(readFileSync(changelogPath(), 'utf8')));
  git('commit', '--quiet', '--all', '-m', branch);
  return branch;
}

const adding = (section) => (text) => text.replace(EMPTY, `${EMPTY}\n${section}`);

/** The check of a pull request, on the commit that merging it now would make, as GitHub does. */
async function check(branch) {
  git('switch', '--quiet', '--detach', 'main');
  git('merge', '--quiet', '--no-ff', '-m', `Try ${branch}`, branch);
  const changelog = readFileSync(changelogPath(), 'utf8');
  const { github, log } = new Run(services, '', '').world({ mayWrite: false });
  await review({ github, log, checkout: () => ({ changelog }) });
}

/** Merges a pull request; the run that this starts. */
function merge(branch) {
  git('switch', '--quiet', 'main');
  git('merge', '--quiet', '--no-ff', '-m', `Merge ${branch}`, branch);
  const commits = git('rev-list', '--first-parent', '--reverse', 'main').split('\n');
  services.main = { commits: [BEFORE_THE_FIRST_RELEASE, ...commits], changelog: readFileSync(changelogPath(), 'utf8') };
  return new Run(services, commits.at(-1), services.main.changelog);
}

/** Lets the run publish until its write `at`, which fails. */
async function stopAt(run, at) {
  for (const job of ['check', 'build', 'candidate']) await run.job(job);
  services.failAt(at, 'before');
  await assert.rejects(run.goOn());
  services.failAt(null);
}

const released = () =>
  services.releases.filter(({ draft }) => !draft).map(({ tag_name: tag, assets }) => [tag, JSON.parse(assets[0].text)]);
const releasedTags = () => released().map(([tag]) => tag);

beforeEach(async () => {
  services = new Services();
  await services.start();
  repo = path.join(services.folder, 'repo');
  mkdirSync(repo);
  git('init', '--quiet', '-b', 'main');
  writeFileSync(changelogPath(), EMPTY);
  git('add', 'CHANGELOG.md');
  git('commit', '--quiet', '-m', 'Begin');
});
afterEach(() => services.stop());

test('a second section waits in its pull request until the first is released', async () => {
  const first = open('first', adding(FIRST));
  await check(first);
  const run = merge(first);
  const second = open('second', adding(SECOND));
  const refusal =
    /9\.8\.0 is not released yet, and there is one release at a time\. Wait until its run has published it/;
  await assert.rejects(check(second), refusal);
  await stopAt(run, 3);
  await assert.rejects(check(second), refusal, 'a tag alone is no release');
  await check(open('other', (text) => text.replace('## Unreleased\n', '## Unreleased\n\n- Later.\n')));
  await run.goOn();
  await check(second);
  await merge(second).goOn();
  assert.deepEqual(releasedTags(), ['v9.8.1', 'v9.8.0']);
});

test('two pull requests that were open together: the later one meets a conflict, and then the refusal', async () => {
  const [first, second] = [open('first', adding(FIRST)), open('second', adding(SECOND))];
  await check(second);
  merge(first);
  await assert.rejects(check(second), /Command failed: git .*merge/);
  assert.match(git('status', '--short'), /^(UU|AA) CHANGELOG\.md$/m);
  git('merge', '--abort');

  git('switch', '--quiet', second);
  assert.throws(() => git('merge', '--quiet', 'main'));
  writeFileSync(changelogPath(), `${EMPTY}\n${SECOND}\n${FIRST}`);
  git('commit', '--quiet', '--all', '-m', 'Merge main');
  await assert.rejects(check(second), /9\.8\.0 is not released yet/);
});

test('a run that cannot go on: a pull request gives its number up and moves the notes to the next one', async () => {
  const lost = merge(open('first', adding(FIRST)));
  await stopAt(lost, 5);
  const withNotes = open('kept-notes', (text) => text.replace('9.8.0 (2027-01-12)', '9.8.0 (not released)'));
  await assert.rejects(check(withNotes), /9\.8\.0 is not released: move its headings into the release/);
  const next = open('next', (text) => text.replace(FIRST, `${BOTH}\n## 9.8.0 (not released)\n\nIts run stopped.\n`));
  await check(next);
  const [tag, image] = [services.tags.get('9.8.0'), services.names.get('9.8.0')];
  await merge(next).goOn();
  const [[number, feed], ...others] = released();
  assert.deepEqual([number, others], ['v9.8.1', []]);
  assert.deepEqual(
    feed.releases.map((each) => [each.number, each.security]),
    [['9.8.1', true]],
  );
  await assert.rejects(lost.goOn(), /9\.8\.0 is not published any more/);
  assert.deepEqual([services.tags.get('9.8.0'), services.names.get('9.8.0')], [tag, image]);
  assert.equal(services.names.get('latest'), services.names.get('9.8.1'));
});

test('two sections that were merged in spite of the check are released one after the other', async () => {
  const first = merge(open('first', adding(FIRST)));
  const second = merge(open('second', adding(SECOND)));
  await assert.rejects(second.goOn(), /9\.8\.0 is not released yet/);
  assert.deepEqual(services.writes, []);
  await first.goOn();
  await second.goOn();
  assert.deepEqual(releasedTags(), ['v9.8.1', 'v9.8.0']);
  assert.equal(services.names.get('latest'), services.names.get('9.8.1'));
});
