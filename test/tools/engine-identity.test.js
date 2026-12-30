// What the image workflow says of a build (tools/engine-identity.mjs), in small repositories of the test's own, and
// how the image build writes it down (deploy/docker/write-version.mjs).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildArguments, officialIdentity } from '../../tools/engine-identity.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOL = path.join(ROOT, 'tools/engine-identity.mjs');
const WRITER = path.join(ROOT, 'deploy/docker/write-version.mjs');
const TIMEOUT = 30_000;

let tmp;
let repo;

// No configuration of the person or the computer: signing or hooks would change what the test makes.
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
const gitIn = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV, timeout: TIMEOUT }).trim();
const git = (...args) => gitIn(repo, ...args);

function commit(message) {
  git('commit', '--quiet', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}

/** The file with the published releases that the workflow makes. */
function releasesFile(releases) {
  const file = path.join(mkdtempSync(path.join(tmp, 'published-')), 'published.json');
  writeFileSync(file, JSON.stringify(releases));
  return file;
}
const noReleases = () => releasesFile([]);

const identity = (more = {}) => officialIdentity({ cwd: repo, kind: 'main', main: 'main', ...more });

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-engine-identity-tool-'));
});
after(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => {
  repo = mkdtempSync(path.join(tmp, 'repo-'));
  git('init', '--quiet', '--initial-branch', 'main');
  commit('one');
  commit('two');
});

describe('the identity of an official build', () => {
  test('no tag: the full commit, its position, no release', () => {
    const head = commit('three');
    assert.deepEqual(identity(), { kind: 'main', commit: head, position: 3, release: null });
  });

  test('a merged branch counts as one commit', () => {
    git('switch', '--quiet', '-c', 'feature');
    const side = commit('side one');
    commit('side two');
    git('switch', '--quiet', 'main');
    git('merge', '--quiet', '--no-ff', '-m', 'merge', 'feature');
    assert.equal(identity().position, 3);
    git('checkout', '--quiet', side);
    assert.throws(() => identity(), /is not a commit of main/);
  });

  test('a tag whose release is not published changes nothing', () => {
    git('tag', '-a', 'v9.8.7', '-m', 'v9.8.7');
    commit('three');
    assert.equal(identity().release, null);
  });

  test('of the published releases, the newest one in the build counts', () => {
    const publishedReleases = [
      { number: '9.8.0', commit: git('rev-parse', 'HEAD~1') },
      { number: '9.8.1', commit: git('rev-parse', 'HEAD') },
    ];
    const head = commit('three');
    publishedReleases.push({ number: '9.9.0', commit: commit('four') }, { number: '9.9.1', commit: 'f'.repeat(40) });
    git('checkout', '--quiet', head);
    assert.deepEqual(identity({ publishedReleases }).release, { number: '9.8.1', position: 2 });
  });

  test('the same commit has the same commit and position through both channels', () => {
    const fromMain = identity();
    git('tag', '-a', 'v9.8.7', '-m', 'v9.8.7');
    commit('three');
    git('checkout', '--quiet', 'v9.8.7');
    const released = identity({ kind: 'release', tag: 'v9.8.7' });
    assert.deepEqual(released.release, { number: '9.8.7', position: 2 });
    assert.deepEqual([released.commit, released.position], [fromMain.commit, fromMain.position]);
  });

  test('a shallow checkout is refused: its count would be wrong', () => {
    const shallow = path.join(repo, 'shallow');
    gitIn(tmp, 'clone', '--quiet', '--depth', '1', pathToFileURL(repo).href, shallow);
    const run = spawnSync(process.execPath, [TOOL, 'main', noReleases()], {
      cwd: shallow,
      encoding: 'utf8',
      timeout: TIMEOUT,
    });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /checkout is shallow/);
  });

  test('the command prints the build arguments of a full clone', () => {
    const clone = path.join(repo, 'clone');
    gitIn(tmp, 'clone', '--quiet', pathToFileURL(repo).href, clone);
    const printed = (...args) => {
      const run = spawnSync(process.execPath, [TOOL, ...args], { cwd: clone, encoding: 'utf8', timeout: TIMEOUT });
      assert.equal(run.stderr, '');
      return run.stdout;
    };
    const textOf = (more) => `${buildArguments(identity(more)).join('\n')}\n`;
    assert.equal(printed('main', noReleases()), textOf());
    const publishedReleases = [{ number: '9.8.7', commit: git('rev-parse', 'HEAD~1') }];
    assert.equal(printed('main', releasesFile(publishedReleases)), textOf({ publishedReleases }));
    assert.equal(printed('release', 'v9.8.7'), textOf({ kind: 'release', tag: 'v9.8.7' }));
  });

  test('an unknown kind and a name that is no release tag are refused', () => {
    assert.throws(() => identity({ kind: 'nightly' }), /Unknown kind/);
    assert.throws(() => identity({ kind: 'release', tag: 'main' }), /not the tag of a release/);
  });
});

describe('version.json of an image', () => {
  /** Runs the build step on an engine folder of its own, with these arguments. */
  function write(lines) {
    const root = mkdtempSync(path.join(tmp, 'engine-'));
    symlinkSync(path.join(ROOT, 'dist'), path.join(root, 'dist'));
    const env = { ...process.env, ...Object.fromEntries(lines.map((line) => line.split('='))) };
    const run = spawnSync(process.execPath, [WRITER, root], { env, encoding: 'utf8', timeout: TIMEOUT });
    const file = path.join(root, 'version.json');
    return { ...run, written: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null };
  }

  test('has what the workflow found', () => {
    const publishedReleases = [{ number: '9.8.7', commit: git('rev-parse', 'HEAD~1') }];
    for (const each of [
      identity(),
      identity({ publishedReleases }),
      identity({ kind: 'release', tag: 'v9.8.7-rc.1' }),
    ]) {
      assert.deepEqual(write(buildArguments(each)).written, each);
    }
  });

  test('of a local build claims no commit and no position', () => {
    const empty = ['ENGINE_COMMIT=', 'ENGINE_POSITION=', 'ENGINE_RELEASE=', 'ENGINE_RELEASE_POSITION='];
    const expected = { kind: 'development', commit: null, position: null, release: null };
    assert.deepEqual(write(['ENGINE_KIND=development', ...empty]).written, expected);
  });

  test('wrong arguments fail the build and write nothing', () => {
    const right = buildArguments(identity());
    const wrong = [
      ['ENGINE_KIND=nightly'],
      ['ENGINE_POSITION='],
      ['ENGINE_POSITION=two'],
      ['ENGINE_COMMIT=27abf9a'],
      ['ENGINE_RELEASE=9.8.7'],
      ['ENGINE_KIND=development'],
      ['ENGINE_KIND=development', 'ENGINE_COMMIT=', 'ENGINE_POSITION=two'],
    ];
    for (const change of wrong) {
      const { status, stderr, written } = write([...right, ...change]);
      assert.equal(status, 1, change.join(' '));
      assert.match(stderr, /make no valid identity/);
      assert.equal(written, null);
    }
  });
});
