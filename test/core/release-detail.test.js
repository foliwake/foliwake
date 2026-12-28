// `channels.changes` with `detail` (docs/contracts/release-diff.md): what each page loses, gets or keeps against live,
// from releases written straight into a folder store. What cannot be known must be told as not known.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { usesKey } from '../../dist/bindings/store.js';
import { codesOf, dataFile, linkedFiles, newItem, pageIn, releaseDetailSite, sha } from './release-detail-site.js';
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
      details: 'shown',
      count: 1,
      changes: [
        {
          item: A,
          kind: 'image',
          change: 'fewer',
          live: [{ version: 1, places: 2 }],
          preview: [{ version: 1, places: 1 }],
          replaced: null,
          now: null,
        },
      ],
    });
    assert.deepEqual(codesOf(answer), ['PAGE_LOST_PICTURES p']);
    assert.equal(answer.detail.complete, true);
  });

  const cases = [
    ['replaced', [`${A}@2`], [`${A}@3`], [['replaced', 1]], []],
    ['removed', [`${A}@1`], [], [['removed', null]], ['PAGE_LOST_PICTURES p']],
    ['added', [], [`${A}@1`], [['added', null]], []],
    ['more', [`${A}@1`], [`${A}@1`, `${A}@1`], [['more', null]], []],
    ['fewer, and another version', [`${A}@1`, `${A}@1`], [`${A}@2`], [['fewer', null]], ['PAGE_LOST_PICTURES p']],
    ['one of two versions', [`${A}@1`, `${A}@2`], [`${A}@2`, `${A}@2`], [['replaced', 1]], []],
    ['two versions swapped', [`${A}@1`, `${A}@2`], [`${A}@2`, `${A}@1`], [['replaced', 2]], []],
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

  /** The items of the page alone, by `[item, change, replaced]`. */
  const toldOf = (page) => page.difference.items.changes.map(({ item, change, replaced }) => [item, change, replaced]);

  test('at another occurrence with another version: other versions, and no kept place is claimed', async () => {
    const live = { items: [`${A}@1`, `${B}@1`] };
    const { page } = await itemsOf(live, { items: [`${B}@1`, `${A}@2`] });
    assert.deepEqual(toldOf(page), [[A, 'other-versions', null]]);
    assert.deepEqual(page.difference.items.changes[0].preview, [{ version: 2, places: 1 }], 'its places are known');
  });

  test('an insertion that shifts the numbers: what is certain, and a difference besides', async () => {
    const added = await itemsOf({ items: [`${A}@1`, `${A}@2`] }, { items: [`${A}@3`, `${A}@1`, `${A}@2`] });
    assert.deepEqual(toldOf(added.page), [[A, 'more', null]]);
    const moved = await itemsOf({ items: [`${A}@1`, `${B}@1`] }, { items: [`${B}@1`, `${A}@1`] });
    assert.deepEqual([toldOf(moved.page), moved.page.difference.other], [[], 'differs']);
  });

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
    assert.deepEqual([page.difference.items.state, page.difference.items.changes], ['record-missing', []]);
    assert.deepEqual(codesOf(answer), ['PAGE_NOT_COMPARED p']);
  });

  test('both sides name the same record: nothing is asked, and nothing is unknown', async () => {
    const items = [`${newItem()}@1`];
    const { page } = await itemsOf({ items, ...lost }, { items, ...lost, text: 'other' });
    assert.deepEqual([page.difference.items.state, page.difference.items.changes], ['compared', []]);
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

describe('a binding that is not whole', () => {
  const versionsAlone = async () => {
    const page = await s.page('p', { items: [`${newItem()}@1`] });
    delete page.bindings.assets.uses;
    return page;
  };
  const soundPage = () => s.page('p', { items: [`${newItem()}@1`], kind: 'audio' });
  const withRow = async (facts) => {
    const page = await soundPage();
    const [[name, row]] = Object.entries(page.bindings.files);
    page.bindings.files = { [name]: { ...row, ...facts } };
    return page;
  };
  const halves = {
    'versions without a uses digest': versionsAlone,
    'a uses digest of no form': async () => {
      const page = await versionsAlone();
      page.bindings.assets.uses = 'sha256:short';
      return page;
    },
    'a uses digest without versions': async () => {
      const page = await s.page('p', { items: [`${newItem()}@1`] });
      delete page.bindings.assets.versions;
      return page;
    },
    'no binding at all where a file of Media is listed': async () =>
      s.page('p', { files: { [`asset:~${newItem()}@1`]: dataFile('c') } }),
    'a linked file without its row': async () => {
      const page = await soundPage();
      page.bindings.files = {};
      return page;
    },
    'a row with another hash': async () => withRow({ sha256: sha('another') }),
    'a row with another size': async () => withRow({ bytes: 11 }),
    'a linked file whose stored copy is not listed': async () => ({ ...(await soundPage()), media: [] }),
    'a row bound to a picture': async () => {
      const picture = `${newItem()}@1`;
      return s.page('p', { items: [picture], files: linkedFiles([picture], 'image') });
    },
    'null in its place': async () => {
      const page = await versionsAlone();
      page.bindings.assets = null;
      return page;
    },
  };
  for (const [name, half] of Object.entries(halves)) {
    test(`${name}: not known on either side, with the warning`, async () => {
      const whole = await s.page('p', { text: 'other' });
      for (const [live, preview] of [
        [await half(), whole],
        [whole, await half()],
      ]) {
        const answer = await s.changes([live], [preview]);
        const { items, pictureFiles } = pageIn(answer, 'p').difference;
        assert.deepEqual([items.state, items.changes], ['binding-unreadable', []]);
        assert.equal(pictureFiles, 'not-known');
        assert.deepEqual(codesOf(answer), ['PAGE_NOT_COMPARED p']);
        assert.equal(answer.detail.complete, false);
      }
    });
  }

  test('the same half on both sides is no equality either', async () => {
    const live = await versionsAlone();
    const answer = await s.changes([live], [{ ...live, body: 'other' }]);
    assert.equal(pageIn(answer, 'p').difference.items.state, 'binding-unreadable');
  });

  test('one record beside two lists of versions: one of them is wrong', async () => {
    const live = await s.page('p', { items: [`${A}@1`] });
    const preview = structuredClone({ ...live, body: 'other' });
    preview.bindings.assets.versions = {};
    const answer = await s.changes([live], [preview]);
    assert.equal(pageIn(answer, 'p').difference.items.state, 'binding-unreadable');
  });

  test('a use that does not fit the kind of its item: the record is unreadable', async () => {
    for (const [kind, use] of [
      ['image', 'file'],
      ['audio', 'image'],
      ['audio', undefined],
    ]) {
      const live = await s.page('p', { items: [`${newItem()}@1`], kind, use });
      const answer = await s.changes([live], [await s.page('p')]);
      assert.equal(pageIn(answer, 'p').difference.items.state, 'record-unreadable', `${kind} ${use}`);
      assert.ok(codesOf(answer).includes('PAGE_NOT_COMPARED p'));
    }
  });

  test('a record that names one place twice, or no place, is unreadable', async () => {
    for (const occ of ['body:image:1', 'nowhere']) {
      const live = await s.page('p', { items: [`${A}@1`, `${A}@1`], occ });
      const answer = await s.changes([live], [await s.page('p')]);
      assert.equal(pageIn(answer, 'p').difference.items.state, 'record-unreadable');
    }
  });
});

describe('files of the source and stored pictures', () => {
  test('a list of files that is no list, or has no file in it: not known', async () => {
    for (const files of [
      'none',
      [],
      { 'data/a.geojson': null },
      { 'data/a.geojson': dataFile('a', { companions: 1 }) },
    ]) {
      const live = await s.page('p');
      live.bindings.files = files;
      const answer = await s.changes([live], [await s.page('p', { text: 'other' })]);
      const { files: told, pictureFiles } = pageIn(answer, 'p').difference;
      assert.deepEqual([told.state, pictureFiles], ['unreadable', 'not-known']);
      assert.deepEqual(codesOf(answer), ['PAGE_NOT_COMPARED p']);
    }
  });

  test('a damaged record of a file: not known, and no loss is made of it', async () => {
    const damaged = { 'data/a.geojson': { ...dataFile('a'), sha256: undefined } };
    const { answer, page } = await itemsOf({ files: damaged }, {});
    assert.deepEqual([page.difference.files.state, page.difference.files.changes], ['unreadable', []]);
    assert.deepEqual(codesOf(answer), ['PAGE_NOT_COMPARED p']);
  });

  test('who may not read files or Media gets the losses and the numbers, and is told what is withheld', async () => {
    const live = { files: { 'data/secret-name.geojson': dataFile('a') }, items: [`${A}@1`] };
    const { answer } = await itemsOf(live, {});
    const asked = { site: 'acme', preview: answer.preview, detail: true };
    const forCi = await s.as('ci').channels.changes(asked);
    const { items, files } = pageIn(forCi, 'p').difference;
    const withheld = { state: 'compared', details: 'withheld', count: 1, changes: [] };
    assert.deepEqual([items, files, forCi.detail.names], [withheld, withheld, null]);
    assert.deepEqual(codesOf(forCi), codesOf(answer));
    assert.deepEqual(codesOf(forCi), ['PAGE_LOST_PICTURES p', 'PAGE_LOST_FILES p']);
    const text = JSON.stringify(forCi);
    for (const fact of ['secret-name', sha('a'), A]) assert.ok(!text.includes(fact), fact);
  });

  test('data files are told by name, with their companions; a file of Media among them is not', async () => {
    const zip = dataFile('zip', { name: 'data/a.zip', ext: 'zip', kind: 'shapefile-zip', type: 'application/zip' });
    const live = {
      'data/a.geojson': dataFile('a', { companions: [zip] }),
      'data/b.geojson': dataFile('b'),
    };
    const preview = {
      'data/b.geojson': dataFile('b2'),
      'data/new.geojson': dataFile('n'),
    };
    const sound = { items: [`${A}@1`], kind: 'audio' };
    const { answer, page } = await itemsOf({ files: live, ...sound }, { files: preview, ...sound });
    assert.deepEqual(
      page.difference.files.changes.map(({ name, companionOf, change }) => [name, companionOf, change]),
      [
        ['data/a.geojson', null, 'removed'],
        ['data/a.zip', 'data/a.geojson', 'removed'],
        ['data/b.geojson', null, 'changed'],
        ['data/new.geojson', null, 'added'],
      ],
    );
    const changed = page.difference.files.changes[2];
    assert.deepEqual(changed.live, { sha256: sha('b'), bytes: 1 });
    assert.deepEqual(changed.preview, { sha256: sha('b2'), bytes: 2 });
    assert.deepEqual(codesOf(answer), ['PAGE_LOST_FILES p']);
  });

  const [one, two] = [`media/${sha('1')}.webp`, `media/${sha('2')}.webp`];
  const cases = [
    ['same', { media: [one] }, { media: [one], text: 'other' }, []],
    ['fewer', { media: [one, two] }, { media: [one] }, ['PAGE_FEWER_PICTURE_FILES p']],
    ['differ', { media: [one] }, { media: [two] }, []],
    [
      'not-known',
      { media: [one, two], items: [`${A}@1`] },
      { media: [one] },
      ['PAGE_LOST_PICTURES p', 'PAGE_FEWER_PICTURE_FILES p'],
    ],
  ];
  for (const [state, live, preview, warnings] of cases) {
    test(`stored picture files: ${state}`, async () => {
      const { answer, page } = await itemsOf(live, preview);
      assert.equal(page.difference.pictureFiles, state);
      assert.equal(page.difference.other, state === 'same' ? 'differs' : 'not-known');
      assert.deepEqual(codesOf(answer), warnings);
    });
  }

  test('a picture of Media replaced beside a lost picture of the source: the fall is told all the same', async () => {
    const three = `media/${sha('3')}.webp`;
    const live = { media: [one, two], items: [`${A}@1`] };
    const fell = await itemsOf(live, { media: [three], items: [`${A}@2`] });
    assert.equal(fell.page.difference.pictureFiles, 'not-known');
    assert.deepEqual(codesOf(fell.answer), ['PAGE_FEWER_PICTURE_FILES p']);
    const same = await itemsOf(live, { media: [one, three], items: [`${A}@2`] });
    assert.deepEqual(codesOf(same.answer), [], 'as many files as before');
  });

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
