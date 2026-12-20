// The acceptance harness of container-blocks §6.1 (tools/compat/acceptance.mjs) without a browser: what the
// comparison reports for each kind of difference, the kit exception, the manifest rules and when a run is
// complete. The allowlist and the test files: acceptance-allowlist.test.js; processes and site compilation:
// acceptance-collectors.test.js; the browser part (readFields): acceptance-collect.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { compareSnapshots } from '../../tools/compat/acceptance/compare.mjs';
import { completenessProblems } from '../../tools/compat/acceptance/completeness.mjs';
import { SHAPES } from '../../tools/compat/acceptance/fields.mjs';
import { refuseRepeatedTargets, sitesOf } from '../../tools/compat/acceptance/manifest.mjs';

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

test('a kit removed from the record is a difference, and the record holds no kit of its engine', () => {
  const removed = compareKits(release({ 'a.js': 'a1' }));
  assert.deepEqual(kinds(removed.differences), ['release.kit after', `release.record files/${KIT}`]);
  assert.equal(removed.differences[0].after, null);
  assert.deepEqual(removed.excepted, []);
});

test("a kit digest that is not its engine's kit is a difference", () => {
  const other = compareKits(release({ [KIT]: 'k3', 'a.js': 'a1' }));
  assert.deepEqual(kinds(other.differences), ['release.kit after', `release.record files/${KIT}`]);
  const unchangedKit = compareKits(release({ [KIT]: 'k2', 'a.js': 'a1' }), 'k1');
  assert.deepEqual(kinds(unchangedKit.differences), ['release.kit after', `release.record files/${KIT}`]);
});

test('a release that ships the old kit while its engine has a new one fails, though both records are alike', () => {
  const stale = compareKits(site().release);
  assert.deepEqual(kinds(stale.differences), ['release.kit after']);
  assert.deepEqual([stale.differences[0].before, stale.differences[0].after], ['k2', 'k1']);
  const staleBefore = compareSnapshots(snapshot({ s: site() }, 'k0'), snapshot({ s: site() }, 'k1'));
  assert.deepEqual(kinds(staleBefore.differences), ['release.kit before']);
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
const EXPECTED = { 'mixed.md': ['BLOCKS_CONTENT_UNEXPECTED'] };
const FULL_SITES = [
  ...['one', 'two', 'three'].map((name) => ({ name })),
  { name: 'four', release: true },
  { name: 'fixture/x', engine: true, expected: EXPECTED },
];

const page = (codes) => ({ body: null, diagnostics: codes.map((code) => ({ code })), result: {} });

function compiled({ release = { id: 'cd_1', problems: [] }, seen = ALL_SHAPES, mixed = EXPECTED['mixed.md'] } = {}) {
  const fixture = { release: { id: null, problems: ['meant to fail'] }, pages: { 'mixed.md': page(mixed) } };
  const sites = { one: {}, two: {}, three: {}, four: { release, seen }, 'fixture/x': fixture };
  return snapshot(sites);
}

const problemsOf = (sites, before, after = before) => completenessProblems({ sites, snapshots: { before, after } });

test('a run of four compiled manifest sites, the fixtures, every shape, releases and expectations is complete', () => {
  assert.deepEqual(problemsOf(FULL_SITES, compiled()), []);
});

test('fewer sites, no engine fixtures, a missing shape or a refused marked release make a run incomplete', () => {
  assert.match(problemsOf(FULL_SITES.slice(1), compiled()).join(), /3 site\(s\) from the manifest/);
  assert.match(problemsOf(FULL_SITES.slice(0, 4), compiled()).join(), /engine fixtures are left out/);
  const noAnchor = compiled({ seen: { ...ALL_SHAPES, 'heading anchor in a field': 0 } });
  assert.deepEqual(problemsOf(FULL_SITES, compiled(), noAnchor), ['after: no site has a heading anchor in a field']);
  const refused = compiled({ release: { id: null, problems: ['missing required file styles/styles.css'] } });
  assert.deepEqual(problemsOf(FULL_SITES, refused, compiled()), [
    'before: four builds no code release: missing required file styles/styles.css',
  ]);
});

test('a declared site missing from a snapshot, or an expected diagnostic not found, make a run incomplete', () => {
  const withoutTwo = compiled();
  delete withoutTwo.sites.two;
  assert.deepEqual(problemsOf(FULL_SITES, compiled(), withoutTwo), ['after: two was not compiled']);
  const accepted = compiled({ mixed: [] });
  assert.deepEqual(problemsOf(FULL_SITES, accepted, compiled()), [
    'before: fixture/x mixed.md has diagnostics [], expected ["BLOCKS_CONTENT_UNEXPECTED"]',
  ]);
});

async function withLinkedSite(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-acceptance-manifest-'));
  try {
    await mkdir(path.join(dir, 'site', 'content'), { recursive: true });
    await symlink(path.join(dir, 'site'), path.join(dir, 'alias'));
    const source = { id: 'content', plugin: 'local-markdown', settings: { root: './content' } };
    const config = { version: 1, sites: [{ id: 'only', code: { root: '.' }, sources: [source] }] };
    await writeFile(path.join(dir, 'site', 'foliwake.config.json'), JSON.stringify(config));
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('two entries that compile the same code and content are refused, in either form, links resolved', () =>
  withLinkedSite(async (dir) => {
    const config = path.join(dir, 'site', 'foliwake.config.json');
    const aliasConfig = path.join(dir, 'alias', 'foliwake.config.json');
    const same = [
      [
        { name: 'a', root: path.join(dir, 'site') },
        { name: 'b', root: path.join(dir, 'alias') },
      ],
      [
        { name: 'c', config },
        { name: 'd', config: aliasConfig, site: 'only' },
      ],
      [
        { name: 'e', config },
        { name: 'f', root: path.join(dir, 'alias') },
      ],
    ];
    for (const [first, second] of same) {
      const message = new RegExp(`${first.name} and ${second.name} are the same site`);
      await assert.rejects(refuseRepeatedTargets([first, second]), message);
    }
    await assert.rejects(refuseRepeatedTargets([{ name: 'g', config, site: 'other' }]), /names no site "other"/);
  }));

test('a given "site" must be a site id', () => {
  for (const site of ['', false, 0, null]) {
    const entry = { name: 'a', config: 'a/foliwake.config.json', site };
    assert.throws(() => sitesOf({ sites: [entry] }, '/m', []), /"site" must be a site id/, String(site));
  }
});
