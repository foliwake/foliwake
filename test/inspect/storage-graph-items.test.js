// Invariants: a catalog version a page is bound to is drawn as every other thing a page uses. One node whoever uses it,
// its private original and the uses record checked like other objects, kept by what keeps other objects, compared with
// the version before; what cannot be read is said; what the catalog says now stands apart from what the release bound,
// and costs a graph without items nothing.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { ASSET_OBJECTS } from '../../dist/catalog/index.js';
import { storageGraphSchema } from '../../dist/core/sites/storage-graph-schema.js';
import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { itemId, originalKey, picture, putPictures, usesKeyOf, versionNode, withPictures } from './graph-pictures.js';
import { OPEN, copy, makeSite, nodeOf, objectOf, page, requestOf, spied, tampered } from './graph-site.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'storage-graph-items-'));
after(() => rm(ROOT, { recursive: true, force: true }));
let dirs = 0;

const ARM = picture(1, 2, { as: 'asset:signals/arm-left' });
const ARM_BY_ID = { ...ARM, as: `asset:~${itemId(1)}` };
const ARM_NEXT = picture(1, 3, { as: ARM.as });
const TOWN = picture(2, 1);

const start = (bodyOf, pictures) => withPictures(page('start', { bodyOf, media: [copy(10)] }), pictures);
const maps = (bodyOf, pictures) => withPictures(page('maps', { bodyOf, media: [copy(11)] }), pictures);

/** A site whose pages are bound to pictures; `ask` checks every answer against the schema. */
async function siteWith({ lists, missing = [], ...options }) {
  const store = createMemoryStore();
  const made = await makeSite(store, path.join(ROOT, `state-${(dirs += 1)}`), options);
  await putPictures(store, lists, missing);
  const spy = spied(store);
  const broken = {};
  const inspector = new StorageInspector({
    storeOf: () => options.wrap?.(spy.store) ?? tampered(spy.store, () => broken),
  });
  const ask = async (pages, request) =>
    storageGraphSchema.parse(await inspector.graph(requestOf(made.site, pages, request)));
  return { ...made, store, spy, ask, broken };
}

const one = (options = {}) =>
  siteWith({ releases: [{ '/start': start(1, [ARM, TOWN]) }], lists: [[ARM, TOWN]], ...options });

const edgesTo = (graph, id) => graph.edges.filter((edge) => edge.to === id).map(({ from, kind }) => `${from} ${kind}`);
const codesOf = (node) => (node.problems ?? []).map(({ code }) => code);

describe('what is drawn', () => {
  test('one picture on two pages is one version and one original, with the references as they were written', async () => {
    const releases = [{ '/start': start(1, [ARM]), '/maps': maps(2, [ARM_BY_ID, TOWN]) }];
    const site = await siteWith({ releases, lists: [[ARM], [ARM_BY_ID, TOWN]] });
    const graph = await site.ask(['start', 'maps']);
    const version = nodeOf(graph, versionNode(ARM));
    assert.deepEqual(version.item, { id: itemId(1), version: 2, kind: 'image', ext: 'png', bytes: 42 });
    assert.deepEqual(version.names, [ARM.as, ARM_BY_ID.as].sort());
    assert.deepEqual(edgesTo(graph, versionNode(ARM)).sort(), ['entry:maps binds', 'entry:start binds']);
    const original = objectOf(graph, originalKey(ARM));
    assert.deepEqual(edgesTo(graph, original.id), [`${versionNode(ARM)} original`]);
    assert.deepEqual([original.presence, original.presenceBy, original.size], ['present', 'head', 42]);
    assert.deepEqual(original.roles, ['original']);
    for (const pictures of [[ARM], [ARM_BY_ID, TOWN]]) {
      assert.equal(objectOf(graph, usesKeyOf(pictures)).presence, 'present');
    }
    assert.equal(graph.coverage.graph.state, 'complete');
    assert.equal(graph.coverage.presence.records.present, 2);
    assert.equal(graph.coverage.presence.checkable, 6, 'two bodies, two copies, two originals');
  });

  test('an SVG is the stored file of the picture that a page is bound to, and an image of the code otherwise', async () => {
    const sign = picture(3, 1, { ext: 'svg' });
    const [shown, fromCode] = [copy(sign.file, 'svg'), copy(12, 'svg')];
    const media = [shown, fromCode];
    const start = withPictures(page('start', { bodyOf: 1, media }), [sign]);
    // The same bytes, and no picture of the catalog: the page took them from the code.
    const maps = withPictures(page('maps', { bodyOf: 2, media: [copy(ARM.file, 'svg')] }), [ARM]);
    const site = await siteWith({ releases: [{ '/start': start, '/maps': maps }], lists: [[sign], [ARM]] });
    const graph = await site.ask(['start', 'maps']);
    const rolesOf = (key) => objectOf(graph, key).roles;
    assert.deepEqual(rolesOf(shown), ['image-copy']);
    assert.deepEqual(rolesOf(fromCode), ['reference-image']);
    assert.deepEqual(rolesOf(copy(ARM.file, 'svg')), ['reference-image'], 'the digest alone is not the file');
    assert.equal(nodeOf(graph, versionNode(sign)).item.ext, 'svg');
  });

  test('no byte of an original is read, and no copy is said to be made from one', async () => {
    const site = await one();
    const graph = await site.ask(['start']);
    const calls = site.spy.calls.filter(([, key]) => key.startsWith('private/'));
    assert.deepEqual(
      calls.map(([name]) => name),
      ['head', 'head'],
    );
    assert.deepEqual(edgesTo(graph, `object:${copy(10)}`), ['entry:start lists']);
  });

  test('the original drawn is the object the retention of bindings keeps', async () => {
    const graph = await (await one()).ask(['start']);
    const { versions } = start(1, [ARM, TOWN]).metadata.assets;
    for (const [name, version] of Object.entries(versions)) {
      const { keys } = await ASSET_OBJECTS.roots(null, name, version);
      assert.deepEqual(
        keys.map((key) => edgesTo(graph, `object:${key}`)),
        [[`item:${name} original`]],
      );
    }
  });
});

describe('what is wrong', () => {
  const away = new StoreError('unavailable', 'test: no answer');
  const headOf = (key, answer) => (store) => ({
    ...store,
    head: async (asked) => (asked === key ? answer() : store.head(asked)),
  });
  const OF_ORIGINAL = {
    'an original that is gone': [{ missing: [originalKey(ARM)] }, 'missing', ['OBJECT_MISSING']],
    'another file in its place': [
      { wrap: headOf(originalKey(ARM), () => ({ status: 'ok', size: 7, contentType: null })) },
      'present',
      ['OBJECT_SIZE_DIFFERS'],
    ],
    'a storage that does not answer': [
      { wrap: headOf(originalKey(ARM), () => Promise.reject(away)) },
      'failed',
      ['OBJECT_CHECK_FAILED'],
    ],
  };
  for (const [what, [options, presence, codes]] of Object.entries(OF_ORIGINAL)) {
    test(`${what}: said of the original, and of nothing else`, async () => {
      const graph = await (await one(options)).ask(['start']);
      const original = objectOf(graph, originalKey(ARM));
      assert.deepEqual([original.presence, codesOf(original)], [presence, codes]);
      assert.equal(graph.coverage.graph.problems, 1);
      assert.equal(objectOf(graph, originalKey(TOWN)).presence, 'present');
    });
  }

  test('a uses record that is gone, or holds other bytes: said, and no reference is made up', async () => {
    const key = usesKeyOf([ARM, TOWN]);
    const gone = await (await one({ missing: [key] })).ask(['start']);
    assert.deepEqual(codesOf(objectOf(gone, key)), ['RECORD_MISSING']);
    const site = await one();
    site.broken[key] = (record) => ({ ...record, uses: [{ ...record.uses[0], as: 'asset:other' }] });
    const other = await site.ask(['start'], { refresh: true });
    assert.deepEqual(codesOf(objectOf(other, key)), ['RECORD_INVALID']);
    for (const graph of [gone, other]) assert.equal(nodeOf(graph, versionNode(ARM)).names, undefined);
  });

  const name = `${itemId(1)}@2`;
  const DAMAGE = {
    'no list of versions': () => null,
    'a name that is no item': ({ [name]: version, ...rest }) => ({ ...rest, 'arm-left@2': version }),
    'version 0': ({ [name]: version, ...rest }) => ({ ...rest, [`${itemId(1)}@0`]: version }),
    'a file name with a path': (all) => ({ ...all, [name]: { ...all[name], sha256: `../${'a'.repeat(61)}` } }),
    'an unknown format': (all) => ({ ...all, [name]: { ...all[name], ext: 'exe' } }),
    'an unknown kind': (all) => ({ ...all, [name]: { ...all[name], kind: 'video' } }),
    'a format of another kind': (all) => ({ ...all, [name]: { ...all[name], ext: 'mp3' } }),
    'a picture of the delivered class': (all) => ({ ...all, [name]: { ...all[name], class: 'media' } }),
    'an unknown key class': (all) => ({ ...all, [name]: { ...all[name], class: 'code' } }),
    'a size that is none': (all) => ({ ...all, [name]: { ...all[name], bytes: -1 } }),
  };
  for (const [what, change] of Object.entries(DAMAGE)) {
    test(`${what}: the page record is invalid, and nothing it names wrongly is asked for`, async () => {
      const entry = start(1, [ARM, TOWN]);
      const assets = { ...entry.metadata.assets, versions: change(entry.metadata.assets.versions) };
      const damaged = { ...entry, metadata: { ...entry.metadata, assets } };
      const site = await one({ releases: [{ '/start': damaged }] });
      const graph = await site.ask(['start']);
      const names = Object.keys(assets.versions ?? {}).sort();
      const isRenamed = !names.includes(name);
      const codes = isRenamed ? ['RECORD_INVALID', 'RECORD_INCONSISTENT'] : ['RECORD_INVALID'];
      assert.deepEqual(codesOf(nodeOf(graph, 'entry:start')), codes);
      assert.equal(graph.coverage.retention.live, 'incomplete', 'the scan reads it by the same rule');
      assert.notEqual(graph.coverage.graph.state, 'complete');
      const asked = site.spy.calls.map(([, key]) => key).filter((key) => key.startsWith('private/'));
      assert.deepEqual(asked, change === DAMAGE['no list of versions'] ? [] : [originalKey(TOWN)]);
    });
  }

  const VALUES = { null: null, 'an object': { toString: null }, 'an array': ['image'], 'a truth value': true };
  const FIELDS = ['sha256', 'ext', 'kind', 'bytes', 'class'];
  test('a value of another type in any field of a binding, or in its place: a damaged record, never a failure', async () => {
    const entry = start(1, [ARM]);
    const { assets } = entry.metadata;
    const versionWith = (field, value) => ({ [name]: { ...assets.versions[name], [field]: value } });
    const damaged = (value) => [
      value,
      { ...assets, uses: value },
      { ...assets, versions: value },
      { ...assets, versions: { [name]: value } },
      ...FIELDS.map((field) => ({ ...assets, versions: versionWith(field, value) })),
    ];
    for (const [what, value] of Object.entries(VALUES)) {
      for (const [i, binding] of damaged(value).entries()) {
        const broken = { ...entry, metadata: { ...entry.metadata, assets: binding } };
        const graph = await (await siteWith({ releases: [{ '/start': broken }], lists: [[ARM]] })).ask(['start']);
        assert.ok(codesOf(nodeOf(graph, 'entry:start')).includes('RECORD_INVALID'), `${what}, place ${i}`);
        assert.equal(graph.coverage.retention.live, 'incomplete', `${what}, place ${i}`);
      }
    }
  });

  test('a page without a list of versions gives no references to a version another page binds', async () => {
    const entry = start(1, [ARM_BY_ID]);
    const { versions: _versions, ...assets } = entry.metadata.assets;
    for (const versions of [undefined, null, []]) {
      const listed = versions === undefined ? assets : { ...assets, versions };
      const broken = { ...entry, metadata: { ...entry.metadata, assets: listed } };
      const releases = [{ '/start': broken, '/maps': maps(2, [ARM]) }];
      const graph = await (await siteWith({ releases, lists: [[ARM_BY_ID], [ARM]] })).ask(['start', 'maps']);
      assert.deepEqual(nodeOf(graph, versionNode(ARM)).names, [ARM.as]);
      assert.ok(codesOf(nodeOf(graph, 'entry:start')).includes('RECORD_INVALID'));
    }
  });

  test('a uses record with a text that is no reference is damaged', async () => {
    for (const as of ['', 'signals/arm-left', 'asset:', 'asset:Arm Left', 'asset:~as_1', 'asset:@org/x', 'asset:a@2']) {
      const pictures = [{ ...ARM, as }];
      const releases = [{ '/start': start(1, pictures) }];
      const graph = await (await siteWith({ releases, lists: [pictures] })).ask(['start']);
      assert.deepEqual(codesOf(objectOf(graph, usesKeyOf(pictures))), ['RECORD_INVALID'], as);
      assert.equal(nodeOf(graph, versionNode(ARM)).names, undefined, as);
    }
  });

  const LIARS = {
    'another file of the same size': { file: 777, bytes: 42 },
    'another file of another size': { file: 777, bytes: 9 },
    'the same file, another size': { bytes: 9 },
  };
  for (const [what, change] of Object.entries(LIARS)) {
    test(`two pages that bind one version to ${what}: a conflict, and every file stays drawn`, async () => {
      const liar = { ...ARM, ...change };
      const releases = [{ '/start': start(1, [ARM]), '/maps': maps(2, [liar]) }];
      const graph = await (await siteWith({ releases, lists: [[ARM]] })).ask(['start', 'maps']);
      assert.deepEqual(codesOf(nodeOf(graph, versionNode(ARM))), ['MERGE_CONFLICT']);
      const files = new Set([ARM, liar].map((each) => `object:${originalKey(each)}`));
      const joined = graph.edges.filter(({ kind }) => kind === 'original').map(({ to }) => to);
      assert.deepEqual(new Set(joined), files);
    });
  }

  test('two releases that bind one version to different files: the version changed', async () => {
    const releases = [{ '/start': start(1, [ARM]) }, { '/start': start(2, [{ ...ARM, file: 777, bytes: 42 }]) }];
    const { diff } = await (await siteWith({ releases, lists: [[ARM]] })).ask(['start'], { diff: true });
    assert.deepEqual(diff.nodes.changed.find(({ id }) => id === versionNode(ARM)).fields, ['assets']);
  });

  /** `entry` with the uses record of `pictures` in the place of its own. */
  const namingUsesOf = (entry, pictures) => {
    const { uses } = start(1, pictures).metadata.assets;
    return { ...entry, metadata: { ...entry.metadata, assets: { ...entry.metadata.assets, uses } } };
  };
  const OTHER_USES = {
    'of another picture': [TOWN],
    'of one picture more': [ARM, TOWN],
    'of another version': [ARM_NEXT],
  };
  for (const [what, others] of Object.entries(OTHER_USES)) {
    test(`a page that names a valid uses record ${what}: a problem of that page, and no reference of it`, async () => {
      const named = others.map((each) => ({ ...each, as: 'asset:not/this' }));
      const releases = [{ '/start': namingUsesOf(start(1, [ARM]), named), '/maps': maps(2, [TOWN]) }];
      const site = await siteWith({ releases, lists: [[ARM], named, [TOWN]] });
      const graph = await site.ask(['start', 'maps']);
      assert.deepEqual(codesOf(nodeOf(graph, 'entry:start')), ['RECORD_INCONSISTENT']);
      assert.deepEqual(codesOf(nodeOf(graph, 'entry:maps')), []);
      assert.equal(nodeOf(graph, versionNode(ARM)).names, undefined);
      assert.deepEqual(nodeOf(graph, versionNode(TOWN)).names, [TOWN.as]);
      assert.equal((await site.ask(['start', 'maps'])).cached, false, 'an answer that holds it is not kept');
    });
  }

  test('a uses record two pages name is believed for the page it fits', async () => {
    const releases = [{ '/start': start(1, [ARM]), '/maps': namingUsesOf(maps(2, [TOWN]), [ARM]) }];
    const graph = await (await siteWith({ releases, lists: [[ARM], [TOWN]] })).ask(['start', 'maps']);
    assert.deepEqual(nodeOf(graph, versionNode(ARM)).names, [ARM.as]);
    assert.deepEqual(codesOf(nodeOf(graph, 'entry:maps')), ['RECORD_INCONSISTENT']);
    assert.deepEqual(codesOf(nodeOf(graph, 'entry:start')), []);
  });
});

describe('kept by, and the version before', () => {
  const releases = [{ '/start': start(1, [ARM, TOWN]) }, { '/start': start(2, [ARM_NEXT, TOWN]) }];
  const lists = [
    [ARM, TOWN],
    [ARM_NEXT, TOWN],
  ];

  test('an original and a uses record are kept by every channel that binds them', async () => {
    const preview = { '/start': start(3, [ARM_NEXT, TOWN]) };
    const graph = await (await siteWith({ releases, preview, lists })).ask(['start']);
    const countsOf = (key) => objectOf(graph, key).referencedBy.counts;
    assert.deepEqual(countsOf(originalKey(TOWN)), { live: 1, preview: 1, history: 1 });
    assert.deepEqual(countsOf(originalKey(ARM_NEXT)), { live: 1, preview: 1 });
    assert.deepEqual(countsOf(usesKeyOf(lists[1])), { live: 1, preview: 1 });
  });

  test('version 3 in the place of version 2: the page record changed, one version came and one went', async () => {
    const { diff } = await (await siteWith({ releases, lists })).ask(['start'], { diff: true });
    assert.equal(diff.state, 'complete');
    const entry = diff.nodes.changed.find(({ id }) => id === 'entry:start');
    assert.ok(entry.fields.includes('assets'));
    const about = (ids) => ids.filter((id) => /^item:|private|assets/.test(id)).sort();
    const nodesOf = (pictures, bound) =>
      [versionNode(pictures), `object:${originalKey(pictures)}`, `object:${usesKeyOf(bound)}`].sort();
    assert.deepEqual(about(diff.nodes.added), nodesOf(ARM_NEXT, lists[1]));
    assert.deepEqual(about(diff.nodes.removed), nodesOf(ARM, lists[0]));
    assert.equal(diff.baseNodes.find(({ kind }) => kind === 'item').item.version, 2);
  });

  test('the same versions: nothing about pictures changed', async () => {
    const same = [{ '/start': start(1, [ARM]) }, { '/start': start(2, [ARM]) }];
    const { diff } = await (await siteWith({ releases: same, lists: [[ARM]] })).ask(['start'], { diff: true });
    assert.ok(!diff.nodes.changed.some(({ fields }) => fields.includes('assets')));
    assert.ok(![...diff.nodes.added, ...diff.nodes.removed].some((id) => /^item:|private|assets/.test(id)));
  });
});

describe('what the catalog says now', () => {
  const NOW = new Map([[itemId(1), { title: 'Arm, hush', path: 'signals/arm-out', version: 3 }]]);
  const read = async () => ({ state: 'read', items: NOW });

  test('it stands apart in item.now, passes the disclosure, and is asked anew for a kept answer', async () => {
    const site = await one();
    const asked = [];
    const ask = async (ids) => (asked.push(ids), read());
    const text = (value) => value.replace('hush', '<hidden>');
    for (const cached of [false, true]) {
      const graph = await site.ask(['start'], { itemsNow: ask, disclosure: { ...OPEN, text } });
      assert.equal(graph.cached, cached);
      const { now, ...bound } = nodeOf(graph, versionNode(ARM)).item;
      assert.deepEqual(now, { title: 'Arm, <hidden>', path: 'signals/arm-out', version: 3 });
      assert.equal(bound.version, 2);
      assert.equal(nodeOf(graph, versionNode(TOWN)).item.now, undefined, 'an item the catalog does not tell of');
      assert.deepEqual(graph.coverage.catalog, { state: 'read' });
    }
    assert.deepEqual(asked, [
      [itemId(1), itemId(2)],
      [itemId(1), itemId(2)],
    ]);
    const other = await site.ask(['start'], { itemsNow: async () => ({ state: 'not-allowed', items: new Map() }) });
    assert.equal(other.cached, true);
    assert.equal(nodeOf(other, versionNode(ARM)).item.now, undefined, 'a kept answer holds nothing another one saw');
    assert.deepEqual(other.coverage.catalog, { state: 'not-allowed' });
  });

  const SILENT = {
    'a catalog that fails': () => Promise.reject(new Error('test')),
    'a question that throws': () => assert.fail('test'),
    'a catalog that does not answer in time': () => new Promise(() => {}),
    'nobody to ask': undefined,
  };
  for (const [what, itemsNow] of Object.entries(SILENT)) {
    test(`${what}: the graph answers without it`, async () => {
      const keep = setInterval(() => {}, 1000); // the timers of an inspection do not hold a process
      const graph = await (await one()).ask(['start'], { itemsNow, limits: { timeMs: 400 } });
      clearInterval(keep);
      assert.deepEqual(graph.coverage.catalog, { state: 'unread' });
      assert.equal(graph.coverage.graph.state, 'complete');
      assert.equal(nodeOf(graph, versionNode(ARM)).presence, 'not-applicable');
    });
  }
});

describe('limits', () => {
  test('what a limit left out is said, and never called missing', async () => {
    const pictures = Array.from({ length: 12 }, (_, i) => picture(i + 1, 1));
    const site = await siteWith({ releases: [{ '/start': start(1, pictures) }], lists: [pictures] });
    const fewChecks = await site.ask(['start'], { limits: { checks: 5 } });
    assert.equal(fewChecks.coverage.presence.unchecked, 9);
    assert.equal(fewChecks.coverage.presence.stoppedBy, 'checks');
    assert.equal(fewChecks.coverage.presence.missing, 0);
    const fewRecords = await site.ask(['start'], { limits: { records: 6 } });
    assert.equal(fewRecords.coverage.presence.records.unchecked, 1);
    assert.equal(nodeOf(fewRecords, versionNode(pictures[0])).names, undefined);
    const fewNodes = await site.ask(['start'], { limits: { nodes: 8 } });
    assert.deepEqual([fewNodes.coverage.graph.state, fewNodes.nodes.length], ['truncated', 8]);
  });

  test('pages without pictures: nobody asks a catalog, and the store gets the requests it always got', async () => {
    const releases = [{ '/start': page('start', { bodyOf: 1, media: [copy(10)], uses: 30 }) }];
    const site = await siteWith({ releases, lists: [] });
    const itemsNow = () => assert.fail('the catalog was asked');
    const graph = await site.ask(['start'], { itemsNow });
    const kinds = site.spy.calls.map(([name, key]) => `${name} ${key.split('/')[0]}`);
    assert.deepEqual(kinds.sort(), [
      'head blobs',
      'head media',
      'readBounded bindings',
      'readBounded content-releases',
      'readBounded refs',
      'readBounded refs',
      'readBounded refs',
      'readBounded site-releases',
      'readBounded site.json',
    ]);
    assert.equal(graph.coverage.catalog, undefined);
    assert.equal(nodeOf(graph, 'entry:start').facts.assets, undefined);
    assert.ok(!graph.nodes.some((node) => 'item' in node));
  });
});
