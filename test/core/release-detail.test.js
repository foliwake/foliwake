// `channels.changes` with `detail` (docs/contracts/release-diff.md): what each page loses, gets or keeps against live,
// from releases written straight into a folder store. What cannot be known must be told as not known.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { usesKey } from '../../dist/bindings/store.js';
import { codesOf, dataFile, newItem, pageIn, releaseDetailSite, sha } from './release-detail-site.js';
import { coreErrorOf } from './helpers.js';

let s;
before(async () => {
  s = await releaseDetailSite();
});
after(() => s?.close());

const A = newItem();
const B = newItem();

/** The items of page `p` with `live` on live and `preview` in the preview. */
async function itemsOf(live, preview) {
  const answer = await s.changes([await s.page('p', live)], [await s.page('p', preview)]);
  return { answer, page: pageIn(answer, 'p') };
}

describe('without detail', () => {
  test('the answer is byte for byte what it was', async () => {
    const live = await s.acme.release('live', [await s.page('gone'), await s.page('p'), await s.page('same')]);
    const pages = [await s.page('new'), await s.page('p', { text: 'other' }), await s.page('same')];
    const preview = await s.acme.release('preview', pages);
    const expected =
      `{"preview":"${preview}","live":"${live}",` +
      '"pages":[{"id":"new","path":"/new","change":"new"},{"id":"p","path":"/p","change":"changed"}],' +
      '"onlyLive":[{"id":"gone","path":"/gone"}]}';
    for (const input of [{}, { detail: false }]) {
      assert.equal(JSON.stringify(await s.as().channels.changes({ site: 'acme', preview, ...input })), expected);
    }
    const { detail, ...rest } = await s.as().channels.changes({ site: 'acme', preview, detail: true });
    assert.equal(JSON.stringify(rest), expected, 'nor does detail change the rest');
    assert.equal(detail.total, 3);
  });

  test('cursor and limit without detail are refused', async () => {
    const preview = await s.acme.release('preview', [await s.page('p')]);
    for (const input of [{ limit: 5 }, { cursor: 'abc' }, { detail: false, limit: 5 }, { detail: true, limit: 101 }]) {
      const failure = await coreErrorOf(s.as().channels.changes({ site: 'acme', preview, ...input }));
      assert.equal(failure.coreError.code, 'INVALID_INPUT');
    }
  });
});

describe('items of Media on a page', () => {
  test('one of two uses of the same picture is lost', async () => {
    const { answer, page } = await itemsOf({ items: [`${A}@1`, `${A}@1`] }, { items: [`${A}@1`] });
    assert.deepEqual(page.difference.items, {
      state: 'compared',
      changes: [
        {
          item: A,
          kind: 'image',
          change: 'fewer',
          live: [{ version: 1, places: 2 }],
          preview: [{ version: 1, places: 1 }],
          replaced: 0,
          now: null,
        },
      ],
    });
    assert.deepEqual(codesOf(answer), ['PAGE_LOST_PICTURES p']);
    assert.equal(answer.detail.complete, true);
  });

  const cases = [
    ['replaced', [`${A}@2`], [`${A}@3`], [['replaced', 1]], []],
    ['removed', [`${A}@1`], [], [['removed', 0]], ['PAGE_LOST_PICTURES p']],
    ['added', [], [`${A}@1`], [['added', 0]], []],
    ['more', [`${A}@1`], [`${A}@1`, `${A}@1`], [['more', 0]], []],
    ['fewer, and another version', [`${A}@1`, `${A}@1`], [`${A}@2`], [['fewer', 1]], ['PAGE_LOST_PICTURES p']],
    ['one of two versions', [`${A}@1`, `${A}@2`], [`${A}@2`, `${A}@2`], [['replaced', 1]], []],
  ];
  for (const [name, live, preview, expected, warnings] of cases) {
    test(`${name}: [${live.length}] → [${preview.length}]`, async () => {
      const { answer, page } = await itemsOf({ items: live }, { items: preview });
      const { state, changes } = page.difference.items;
      assert.equal(state, 'compared');
      assert.deepEqual(
        changes.map((change) => [change.change, change.replaced]),
        expected,
      );
      assert.deepEqual(codesOf(answer), warnings);
    });
  }

  test('one picture taken for another: one is lost, and the other is no excuse', async () => {
    const { answer, page } = await itemsOf({ items: [`${A}@1`] }, { items: [`${B}@1`] });
    const told = Object.fromEntries(page.difference.items.changes.map(({ item, change }) => [item, change]));
    assert.deepEqual(told, { [A]: 'removed', [B]: 'added' });
    assert.deepEqual(codesOf(answer), ['PAGE_LOST_PICTURES p']);
  });

  test('a file of another kind is told by the same rules, and warned of as a file', async () => {
    const sound = { kind: 'audio' };
    const { answer, page } = await itemsOf({ items: [`${A}@1`], ...sound }, { items: [], ...sound });
    assert.deepEqual([page.difference.items.changes[0].kind, page.difference.pictureFiles], ['audio', 'same']);
    assert.deepEqual(codesOf(answer), ['PAGE_LOST_FILES p']);
  });
});

describe('a uses record that is gone or damaged', () => {
  const lost = { isKept: false };

  test('numbers are null, never 0; what the versions alone tell is told', async () => {
    const [one, two] = [newItem(), newItem()];
    const live = { items: [`${one}@1`, `${two}@1`], ...lost };
    const { answer, page } = await itemsOf(live, { items: [`${two}@2`] });
    const { state, changes } = page.difference.items;
    assert.equal(state, 'record-missing');
    assert.deepEqual(
      changes.map(({ item, change, replaced, live: was }) => [item, change, replaced, was]).sort(),
      [
        [one, 'removed', null, [{ version: 1, places: null }]],
        [two, 'other-versions', null, [{ version: 1, places: null }]],
      ].sort(),
    );
    assert.deepEqual(codesOf(answer), ['PAGE_LOST_PICTURES p', 'PAGE_NOT_COMPARED p']);
    assert.equal(answer.detail.complete, false);
    assert.equal(page.difference.other, 'not-known');
  });

  test('the same versions: no change is listed, and the page says that it was not compared', async () => {
    const item = newItem();
    const { answer, page } = await itemsOf({ items: [`${item}@1`, `${item}@1`], ...lost }, { items: [`${item}@1`] });
    assert.deepEqual(page.difference.items, { state: 'record-missing', changes: [] });
    assert.deepEqual(codesOf(answer), ['PAGE_NOT_COMPARED p']);
  });

  test('both sides name the same record: nothing is asked, and nothing is unknown', async () => {
    const items = [`${newItem()}@1`];
    const { page } = await itemsOf({ items, ...lost }, { items, ...lost, text: 'other' });
    assert.deepEqual(page.difference.items, { state: 'compared', changes: [] });
    assert.equal(page.difference.other, 'differs');
  });

  test('a record with other bytes, and one that binds other versions, are unreadable', async () => {
    const item = newItem();
    const damaged = await s.page('p', { items: [`${item}@1`], ...lost });
    await s.acme.put(usesKey('assets', damaged.bindings.assets.uses), { schema: 'asset-uses/1', uses: [] });
    const first = await s.changes([damaged], [await s.page('p')]);
    assert.equal(pageIn(first, 'p').difference.items.state, 'record-unreadable');
    const other = await s.page('p', { items: [`${item}@2`] });
    other.bindings.assets.versions = { ...other.bindings.assets.versions, ...damaged.bindings.assets.versions };
    const second = await s.changes([other], [await s.page('p')]);
    assert.equal(pageIn(second, 'p').difference.items.state, 'record-unreadable');
    assert.deepEqual(codesOf(second), ['PAGE_LOST_PICTURES p', 'PAGE_NOT_COMPARED p']);
  });
});

describe('files of the source and stored pictures', () => {
  test('data files are told by name, with their companions; a file of Media among them is not', async () => {
    const zip = dataFile('zip', { name: 'data/a.zip', ext: 'zip', kind: 'shapefile-zip', type: 'application/zip' });
    const live = {
      'data/a.geojson': dataFile('a', { companions: [zip] }),
      'data/b.geojson': dataFile('b'),
      [`asset:~${A}@1`]: dataFile('c'),
    };
    const preview = { 'data/b.geojson': dataFile('b2'), 'data/new.geojson': dataFile('n') };
    const { answer, page } = await itemsOf({ files: live }, { files: preview });
    assert.deepEqual(
      page.difference.files.map(({ name, companionOf, change }) => [name, companionOf, change]),
      [
        ['data/a.geojson', null, 'removed'],
        ['data/a.zip', 'data/a.geojson', 'removed'],
        ['data/b.geojson', null, 'changed'],
        ['data/new.geojson', null, 'added'],
      ],
    );
    const changed = page.difference.files[2];
    assert.deepEqual(changed.live, { sha256: sha('b'), bytes: 1 });
    assert.deepEqual(changed.preview, { sha256: sha('b2'), bytes: 2 });
    assert.deepEqual(codesOf(answer), ['PAGE_LOST_FILES p']);
  });

  const [one, two] = [`media/${sha('1')}.webp`, `media/${sha('2')}.webp`];
  const cases = [
    ['same', { media: [one] }, { media: [one], text: 'other' }, []],
    ['fewer', { media: [one, two] }, { media: [one] }, ['PAGE_FEWER_PICTURE_FILES p']],
    ['differ', { media: [one] }, { media: [two] }, []],
    ['not-known', { media: [one, two], items: [`${A}@1`] }, { media: [one] }, ['PAGE_LOST_PICTURES p']],
  ];
  for (const [state, live, preview, warnings] of cases) {
    test(`stored picture files: ${state}`, async () => {
      const { answer, page } = await itemsOf(live, preview);
      assert.equal(page.difference.pictureFiles, state);
      assert.equal(page.difference.other, state === 'same' ? 'differs' : 'not-known');
      assert.deepEqual(codesOf(answer), warnings);
    });
  }

  test('the stored copy of a data file is no picture', async () => {
    const files = { 'data/a.geojson': dataFile('a') };
    const { page } = await itemsOf({ files, media: [`media/${sha('a')}.geojson`] }, {});
    assert.equal(page.difference.pictureFiles, 'same');
  });

  test('another title is another content, whatever else changed', async () => {
    const { page } = await itemsOf({ items: [`${A}@1`] }, { items: [`${A}@2`], title: 'Another' });
    assert.equal(page.difference.other, 'differs');
  });
});
