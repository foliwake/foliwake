// The acceptance harness of container-blocks §6.1 (tools/compat/acceptance.mjs) without a browser: what the
// comparison reports for each kind of difference, the kit exception, the manifest rules and when a run is
// complete. The allowlist and the test files: acceptance-allowlist.test.js; processes and site compilation:
// acceptance-collectors.test.js; the browser part (readFields): acceptance-collect.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compareSnapshots } from '../../tools/compat/acceptance/compare.mjs';
import { completenessProblems } from '../../tools/compat/acceptance/completeness.mjs';
import { SHAPES } from '../../tools/compat/acceptance/fields.mjs';
import { sitesOf } from '../../tools/compat/acceptance/manifest.mjs';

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

const snapshot = (sites, kitDigest = 'k1') => ({ engine: { root: '/engine', kitDigest }, sites });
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

function release(files, id = 'cd_2') {
  return { id, record: { schema: 'code-release/1', files }, problems: [] };
}

function compareKits(afterRelease, afterKit = 'k2') {
  return compareSnapshots(snapshot({ s: site() }), snapshot({ s: site({ release: afterRelease }) }, afterKit));
}

test("a kit digest that changed with the engines' kits, and the release ID, are excepted; nothing else", () => {
  const kitOnly = compareKits(release({ [KIT]: 'k2', 'a.js': 'a1' }));
  assert.deepEqual(kitOnly.differences, []);
  assert.deepEqual(kinds(kitOnly.excepted), [`release.record files/${KIT}`, 'release.id ']);
  const more = compareKits(release({ [KIT]: 'k2', 'a.js': 'a2' }));
  assert.deepEqual(kinds(more.differences), ['release.record files/a.js']);
  assert.deepEqual(kinds(more.excepted), [`release.record files/${KIT}`]);
});

test('a kit removed from the record is a difference (the release ID follows from it)', () => {
  const removed = compareKits(release({ 'a.js': 'a1' }));
  assert.deepEqual(kinds(removed.differences), [`release.record files/${KIT}`]);
  assert.deepEqual(removed.excepted, []);
});

test("a kit digest that is not the after engine's kit is a difference", () => {
  const other = compareKits(release({ [KIT]: 'k3', 'a.js': 'a1' }));
  assert.deepEqual(kinds(other.differences), [`release.record files/${KIT}`]);
  const unchangedKit = compareKits(release({ [KIT]: 'k2', 'a.js': 'a1' }), 'k1');
  assert.deepEqual(kinds(unchangedKit.differences), [`release.record files/${KIT}`]);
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

test('the manifest resolves paths against its folder and refuses unclear or repeated sites', () => {
  const listed = [
    { name: 'a', config: 'a/foliwake.config.json', release: true },
    { name: 'b', root: '../b' },
  ];
  assert.deepEqual(sitesOf({ sites: listed }, '/m', []), [
    { name: 'a', config: '/m/a/foliwake.config.json', site: undefined, release: true },
    { name: 'b', root: '/b', release: false },
  ]);
  assert.throws(() => sitesOf({ sites: [{ name: 'a', config: 'x', root: 'y' }] }, '/m', []), /exactly one/);
  assert.throws(() => sitesOf({ sites: [{ name: 'a', root: 'x', release: 'yes' }] }, '/m', []), /"release"/);
  assert.throws(() => sitesOf({ sites: [{ name: 'f', root: 'x' }] }, '/m', [{ name: 'f', root: '/f' }]), /twice/);
  assert.deepEqual(sitesOf({ engineFixtures: false }, '/m', [{ name: 'f', root: '/f' }]), []);
});

const ALL_SHAPES = Object.fromEntries(SHAPES.map((shape) => [shape, 1]));
const FULL_SITES = [
  ...['one', 'two', 'three'].map((name) => ({ name })),
  { name: 'four', release: true },
  { name: 'fixture/x', engine: true },
];

function compiled(release = { id: 'cd_1', problems: [] }, seen = ALL_SHAPES) {
  const sites = { four: { release, seen }, 'fixture/x': { release: { id: null, problems: ['meant to fail'] } } };
  return snapshot(sites);
}

const problemsOf = (sites, before, after = before) => completenessProblems({ sites, snapshots: { before, after } });

test('a run of four manifest sites, the engine fixtures, every shape and the marked releases is complete', () => {
  assert.deepEqual(problemsOf(FULL_SITES, compiled()), []);
});

test('fewer sites, no engine fixtures, a missing shape or a refused marked release make a run incomplete', () => {
  assert.match(problemsOf(FULL_SITES.slice(1), compiled()).join(), /3 site\(s\) from the manifest/);
  assert.match(problemsOf(FULL_SITES.slice(0, 4), compiled()).join(), /engine fixtures are left out/);
  const noAnchor = compiled(undefined, { ...ALL_SHAPES, 'heading anchor in a field': 0 });
  assert.deepEqual(problemsOf(FULL_SITES, compiled(), noAnchor), ['after: no site has a heading anchor in a field']);
  const refused = compiled({ id: null, problems: ['missing required file styles/styles.css'] });
  assert.deepEqual(problemsOf(FULL_SITES, refused, compiled()), [
    'before: four builds no code release: missing required file styles/styles.css',
  ]);
});
