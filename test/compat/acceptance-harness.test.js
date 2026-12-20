// The acceptance harness of container-blocks §6.1 (tools/compat/acceptance.mjs) without a browser: what the
// comparison reports for each kind of difference, the kit exception, the allowlist and its unused entries, the
// manifest rules and the changed test files between two checkouts. The browser part (readFields) runs in
// test/compat/acceptance-collect.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { applyAllowlist, parseAllowlist } from '../../tools/compat/acceptance/allowlist.mjs';
import { compareSnapshots } from '../../tools/compat/acceptance/compare.mjs';
import { sitesOf } from '../../tools/compat/acceptance/manifest.mjs';
import { testChanges } from '../../tools/compat/acceptance/tests.mjs';

const KIT = '_foliwake/block-kit.js';
const DIAGNOSTIC = { code: 'X_ONE', severity: 'warning', file: 'a.md', line: 1, column: 1, message: 'm', fix: null };

/** A compiled site as collect.mjs writes it, with one page and one block. */
function site(overrides = {}) {
  return {
    pages: { 'a.md': { body: '<p>Hello</p>', diagnostics: [DIAGNOSTIC], result: { id: 'a', path: '/a' } } },
    diagnostics: [],
    examples: [{ name: 'card', examples: [{ id: 'one', html: '<div data-component="card"></div>' }] }],
    blocks: { packDigest: 'p1', signatures: { card: 's1' }, blocksJson: { card: { fields: [] } } },
    release: { id: 'cd_1', record: { schema: 'code-release/1', files: { [KIT]: 'k1', 'a.js': 'a1' } }, problems: [] },
    fields: { 'a.md': [{ component: 'card', fields: { title: 'T' } }] },
    ...overrides,
  };
}

const snapshot = (sites) => ({ engine: { root: '/engine' }, sites });
const differencesOf = (before, after) => compareSnapshots(snapshot(before), snapshot(after)).differences;
const kinds = (differences) => differences.map((difference) => `${difference.kind} ${difference.key}`);

test('identical snapshots have no difference', () => {
  assert.deepEqual(compareSnapshots(snapshot({ s: site() }), snapshot({ s: site() })), {
    differences: [],
    excepted: [],
  });
});

test('a body differs byte for byte, with where it parts', () => {
  const page = { ...site().pages['a.md'], body: '<p>Hello!</p>' };
  const [difference] = differencesOf({ s: site() }, { s: site({ pages: { 'a.md': page } }) });
  assert.equal(difference.kind, 'page.body');
  assert.equal(difference.at, 8);
  assert.equal(difference.after, '<p>Hello!</p>');
});

test('diagnostics are compared as a multiset: order aside, each added or removed one named by code', () => {
  const second = { ...DIAGNOSTIC, code: 'X_TWO' };
  const before = site({ pages: { 'a.md': { ...site().pages['a.md'], diagnostics: [DIAGNOSTIC, second] } } });
  const reordered = site({ pages: { 'a.md': { ...site().pages['a.md'], diagnostics: [second, DIAGNOSTIC] } } });
  assert.deepEqual(differencesOf({ s: before }, { s: reordered }), []);
  const changed = site({ pages: { 'a.md': { ...site().pages['a.md'], diagnostics: [{ ...DIAGNOSTIC, fix: 'f' }] } } });
  const found = differencesOf({ s: site() }, { s: changed }).map((d) => `${d.change} ${d.code}`);
  assert.deepEqual(found, ['removed X_ONE', 'added X_ONE']);
});

test('the rest of a page result is deep-equal whatever its key order', () => {
  const reordered = site({ pages: { 'a.md': { ...site().pages['a.md'], result: { path: '/a', id: 'a' } } } });
  assert.deepEqual(differencesOf({ s: site() }, { s: reordered }), []);
  const moved = site({ pages: { 'a.md': { ...site().pages['a.md'], result: { id: 'a', path: '/b' } } } });
  assert.deepEqual(kinds(differencesOf({ s: site() }, { s: moved })), ['page.result a.md']);
});

test('pages and sites compiled by one engine only are differences', () => {
  const twoPages = site({ pages: { ...site().pages, 'b.md': site().pages['a.md'] } });
  assert.deepEqual(kinds(differencesOf({ s: site() }, { s: twoPages })), ['page b.md']);
  assert.deepEqual(kinds(differencesOf({ s: site() }, { s: site(), t: site() })), ['site t']);
});

test('pack digest, signatures, blocks.json, examples and fields are each compared', () => {
  const after = site({
    blocks: { packDigest: 'p2', signatures: { card: 's2' }, blocksJson: { card: { fields: [{ name: 'x' }] } } },
    examples: [{ name: 'card', examples: [{ id: 'one', html: '<div data-component="card">x</div>' }] }],
    fields: { 'a.md': [{ component: 'card', fields: { title: 'U' } }] },
  });
  const found = kinds(differencesOf({ s: site() }, { s: after }));
  assert.deepEqual(found, [
    'examples card',
    'blocks.pack-digest ',
    'blocks.signature card',
    'blocks.json card',
    'fields a.md',
  ]);
});

test('a changed kit digest and the release ID that follows from it are excepted, nothing else', () => {
  const kitOnly = {
    id: 'cd_2',
    record: { schema: 'code-release/1', files: { [KIT]: 'k2', 'a.js': 'a1' } },
    problems: [],
  };
  const result = compareSnapshots(snapshot({ s: site() }), snapshot({ s: site({ release: kitOnly }) }));
  assert.deepEqual(result.differences, []);
  assert.deepEqual(kinds(result.excepted), [`release.record files/${KIT}`, 'release.id ']);
  const more = { ...kitOnly, record: { ...kitOnly.record, files: { [KIT]: 'k2', 'a.js': 'a2' } } };
  const both = compareSnapshots(snapshot({ s: site() }), snapshot({ s: site({ release: more }) }));
  assert.deepEqual(kinds(both.differences), ['release.record files/a.js']);
});

test('a release ID that changes with an identical record is a difference', () => {
  const sameRecord = { ...site().release, id: 'cd_9' };
  assert.deepEqual(kinds(differencesOf({ s: site() }, { s: site({ release: sameRecord }) })), ['release.id ']);
});

test('release problems are compared', () => {
  const refused = { id: null, record: null, problems: ['missing required file styles/styles.css'] };
  const found = differencesOf({ s: site() }, { s: site({ release: refused }) }).map((d) => `${d.kind} ${d.change}`);
  assert.ok(found.includes('release.problems added'));
});

test('the allowlist allows what it names, by kind, site and key globs and code; the rest fails', () => {
  const differences = [
    { site: 'lessons', kind: 'page.diagnostics', key: 'ge/a.md', change: 'added', code: 'REFERENCE_UNKNOWN' },
    { site: 'lessons', kind: 'page.diagnostics', key: 'ge/b.md', change: 'added', code: 'OTHER' },
    { site: '(engine)', kind: 'tests', key: 'test/content/site-blocks.test.js', change: 'modified' },
  ];
  const allowlist = parseAllowlist({
    entries: [
      { kind: 'page.diagnostics', site: 'less*', key: 'ge/*', code: 'REFERENCE_UNKNOWN', reason: 'now an error' },
      { kind: 'tests', key: 'test/content/site-blocks.test.js', reason: 'a link in a list item is valid' },
      { kind: 'page.body', reason: 'matches nothing' },
    ],
  });
  const { allowed, failing, unused } = applyAllowlist(differences, allowlist);
  assert.deepEqual(
    allowed.map((d) => d.reason),
    ['now an error', 'a link in a list item is valid'],
  );
  assert.deepEqual(
    failing.map((d) => d.key),
    ['ge/b.md'],
  );
  assert.deepEqual(unused, [{ kind: 'page.body', reason: 'matches nothing' }]);
});

test('an allowlist entry needs a kind and a reason', () => {
  assert.throws(() => parseAllowlist({ entries: [{ kind: 'tests' }] }), /"reason" is required/);
  assert.throws(() => parseAllowlist({ entries: [{ reason: 'why' }] }), /"kind" is required/);
  assert.deepEqual(parseAllowlist({}), []);
});

test('the manifest resolves paths against its folder and refuses unclear or repeated sites', () => {
  const sites = sitesOf(
    {
      sites: [
        { name: 'a', config: 'a/foliwake.config.json' },
        { name: 'b', root: '../b' },
      ],
    },
    '/m',
    [],
  );
  assert.deepEqual(sites, [
    { name: 'a', config: '/m/a/foliwake.config.json', site: undefined },
    { name: 'b', root: '/b' },
  ]);
  assert.throws(() => sitesOf({ sites: [{ name: 'a', config: 'x', root: 'y' }] }, '/m', []), /exactly one/);
  assert.throws(() => sitesOf({ sites: [{ name: 'f', root: 'x' }] }, '/m', [{ name: 'f', root: '/f' }]), /twice/);
  assert.deepEqual(sitesOf({ engineFixtures: false }, '/m', [{ name: 'f', root: '/f' }]), []);
});

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30_000 });
}

async function repositoryWithTests(dir) {
  const before = path.join(dir, 'before');
  await mkdir(path.join(before, 'test'), { recursive: true });
  for (const name of ['kept', 'changed', 'deleted'])
    await writeFile(path.join(before, 'test', `${name}.test.js`), name);
  git(before, 'init', '-q');
  git(before, 'add', 'test');
  git(
    before,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '-m',
    'tests',
  );
  const after = path.join(dir, 'after');
  git(before, 'worktree', 'add', '-q', '--detach', after);
  return { before, after };
}

test('changed and deleted test files are differences of kind tests; new ones are not', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-tests-'));
  try {
    const { before, after } = await repositoryWithTests(dir);
    await writeFile(path.join(after, 'test', 'changed.test.js'), 'changed again');
    await unlink(path.join(after, 'test', 'deleted.test.js'));
    await writeFile(path.join(after, 'test', 'new.test.js'), 'new');
    const found = (await testChanges(before, after)).map((d) => `${d.change} ${d.key}`);
    assert.deepEqual(found, ['modified test/changed.test.js', 'deleted test/deleted.test.js']);
    await writeFile(path.join(before, 'test', 'kept.test.js'), 'dirty');
    await assert.rejects(testChanges(before, after), /uncommitted changes under test/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
