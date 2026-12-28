// The media catalog through core (src/core/media): a picture uploaded through the files API gets a name, versions and
// texts; a name that was changed still finds it; each request is applied once; and what a new version must pass.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { newRequestId, requestTime } from '../../dist/catalog/index.js';
import { imageFactsOf } from '../../dist/files/upload/receipts.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { openStore } from '../../dist/store/index.js';
import { fileOf, mediaSites, newRequest, png, refusedWith } from './media-site.js';

let t;
let core;
before(async () => {
  t = await mediaSites();
  core = t.author;
});
after(() => t?.close());

let colour = 0;
/** A new picture stored in site `a`, of bytes no other test uses. */
const stored = async (width = 40, height = 30) =>
  t.upload('a', await png(width, height, { r: ++colour % 256, g: colour >> 8, b: 7 }));

/** A new item over a new picture. */
async function created(path, extra = {}) {
  const file = await stored();
  const { item } = await core.media.create({ site: 'a', request: newRequest(), path, file, ...extra });
  return { file, item };
}

const change = (item) => ({ site: 'a', request: newRequest(), item: item.path, rev: item.rev });

describe('one item', () => {
  test('is created with its texts, its version and the dimensions of the picture', async () => {
    const file = await stored(64, 48);
    const request = newRequest();
    const texts = { title: 'Left arm', alt: { en: 'A driver signals left.' }, tags: ['signals', 'arm', 'arm'] };
    const answer = await core.media.create({ site: 'a', request, path: 'one/left-arm', file, ...texts });
    assert.equal(answer.outcome, 'created');
    const { item } = answer;
    assert.deepEqual([item.path, item.kind, item.title, item.current], ['one/left-arm', 'image', 'Left arm', 1]);
    assert.deepEqual([item.alt, item.tags], [texts.alt, ['arm', 'arm', 'signals']]);
    const [version] = item.versions;
    assert.deepEqual([version.sha256, version.bytes, version.ext], [file.sha256, file.bytes, 'png']);
    assert.deepEqual([version.width, version.height, version.by], [64, 48, 'test:author']);
    assert.deepEqual(await core.media.get({ site: 'a', item: 'one/left-arm' }), item);
    assert.deepEqual(await core.media.get({ site: 'a', item: `~${item.id}` }), item);
  });

  test('a new version is the current one; the old one stays', async () => {
    const { item, file } = await created('one/versions');
    const next = await stored(20, 10);
    const answer = await core.media.addVersion({ ...change(item), file: next });
    assert.deepEqual([answer.outcome, answer.item.current], ['changed', 2]);
    assert.deepEqual(
      answer.item.versions.map(({ n, sha256, width }) => [n, sha256, width]),
      [
        [1, file.sha256, 40],
        [2, next.sha256, 20],
      ],
    );
    // The bytes of an older version are no duplicate: adding them is how a version is restored.
    const back = await core.media.addVersion({ ...change(answer.item), file });
    assert.deepEqual([back.item.current, back.item.versions[2].sha256], [3, file.sha256]);
  });

  test('a renamed item is found by its old path, which no other item may take', async () => {
    const { item } = await created('one/before');
    const moved = await core.media.move({ ...change(item), to: 'one/after' });
    assert.deepEqual([moved.item.path, moved.item.aliases], ['one/after', ['one/before']]);
    const byOldPath = await core.media.get({ site: 'a', item: 'one/before' });
    assert.deepEqual([byOldPath.id, byOldPath.path], [item.id, 'one/after']);
    const taken = { site: 'a', request: newRequest(), file: await stored() };
    const codeAt = async (path) => (await refusedWith(core.media.create({ ...taken, path }))).code;
    assert.equal(await codeAt('one/before'), 'CATALOG_NAME_IS_ALIAS');
    assert.equal(await codeAt('one/after'), 'CATALOG_NAME_TAKEN');
  });

  test('an edit sets the fields it names and keeps the others', async () => {
    const { item } = await created('one/texts', { title: 'First', alt: 'Before', tags: ['x'] });
    const { item: edited } = await core.media.edit({ ...change(item), alt: 'After' });
    assert.deepEqual([edited.title, edited.alt, edited.tags], ['First', 'After', ['x']]);
    const { item: tagged } = await core.media.edit({ ...change(edited), tags: ['winter', 'road', 'winter'] });
    assert.deepEqual([tagged.tags, tagged.alt], [['road', 'winter', 'winter'], 'After']);
    const { item: untagged } = await core.media.edit({ ...change(tagged), tags: [] });
    assert.deepEqual([untagged.tags, untagged.alt], [[], 'After']);
  });
});

describe('a request is applied once', () => {
  /** Each kind of change: the request of it, and what a second request of other content is. */
  const CHANGES = {
    create: async () => ({ path: `retry/create-${colour}`, file: await stored() }),
    addVersion: async () => ({ ...change((await created(`retry/version-${colour}`)).item), file: await stored() }),
    edit: async () => ({ ...change((await created(`retry/edit-${colour}`)).item), title: 'Edited' }),
    move: async () => ({ ...change((await created(`retry/move-${colour}`)).item), to: `retry/moved-${colour}` }),
  };

  for (const [name, inputOf] of Object.entries(CHANGES)) {
    test(`${name}: the same request again gives the same answer; its id for another change is refused`, async () => {
      const input = { ...(await inputOf()), site: 'a', request: newRequest() };
      const state = () => core.media.request({ site: 'a', request: input.request });
      assert.equal((await state()).state, 'unknown');
      const first = await core.media[name](input);
      assert.deepEqual(await core.media[name](input), first);
      assert.deepEqual(await state(), { request: input.request, state: 'applied', reason: null });
      const other = name === 'move' ? { to: 'retry/elsewhere' } : name === 'edit' ? { title: 'Else' } : null;
      const changed = { ...input, ...(other ?? { file: await stored() }) };
      assert.equal((await refusedWith(core.media[name](changed))).code, 'CATALOG_REQUEST_REUSED');
    });
  }

  test('of two changes of one revision, one is refused and says so', async () => {
    const { item } = await created('retry/two-writers');
    const titles = ['One', 'Two'].map((title) => core.media.edit({ ...change(item), title }));
    const answers = await Promise.allSettled(titles);
    assert.deepEqual(answers.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
    const { reason } = answers.find(({ status }) => status === 'rejected');
    assert.equal(reason.coreError.code, 'CATALOG_ITEM_CHANGED');
  });

  test('two people who add the same picture under one name at once make one item', async () => {
    const file = await stored();
    const add = () => core.media.create({ site: 'a', request: newRequest(), path: 'retry/same', file });
    const answers = await Promise.all([add(), add()]);
    assert.deepEqual(answers.map(({ outcome }) => outcome).sort(), ['created', 'unchanged']);
    assert.equal(answers[0].item.id, answers[1].item.id);
  });
});

describe('the rule of duplicates', () => {
  test('the same bytes under another name are refused, naming the item, unless asked for', async () => {
    const { file } = await created('same/first');
    const again = () => ({ site: 'a', request: newRequest(), path: 'same/second', file });
    const refused = await refusedWith(core.media.create(again()));
    assert.equal(refused.code, 'MEDIA_DUPLICATE');
    assert.match(refused.message, /same\/first/);
    const second = await core.media.create({ ...again(), allowDuplicate: true });
    assert.equal(second.outcome, 'created');
  });

  test('the current bytes again, as a file or a version, change nothing', async () => {
    const { item, file } = await created('same/unchanged');
    const create = await core.media.create({ site: 'a', request: newRequest(), path: item.path, file });
    const version = await core.media.addVersion({ ...change(item), file });
    for (const answer of [create, version]) assert.deepEqual([answer.outcome, answer.item], ['unchanged', item]);
  });

  test('a version may have the bytes of another item', async () => {
    const { file } = await created('same/lender');
    const { item } = await created('same/borrower');
    assert.equal((await core.media.addVersion({ ...change(item), file })).outcome, 'changed');
  });
});

describe('a file must be stored in the site before a version names it', () => {
  const ways = {
    create: async (file) => ({ site: 'a', request: newRequest(), path: `stored/new-${colour}`, file }),
    addVersion: async (file) => ({ ...change((await created(`stored/item-${++colour}`)).item), file }),
  };
  for (const [name, inputOf] of Object.entries(ways)) {
    test(`${name}: unknown bytes and bytes of another site only are refused alike, before anything else`, async () => {
      const elsewhere = await t.upload('b', await png(9, 9, { r: 1, g: 2, b: ++colour % 256 }));
      const nowhere = fileOf(Buffer.from(`no file ${colour}`));
      const answers = [];
      for (const file of [elsewhere, nowhere]) answers.push(await refusedWith(core.media[name](await inputOf(file))));
      assert.equal(answers[0].code, 'MEDIA_FILE_NOT_STORED');
      assert.deepEqual(answers[0], answers[1]);
    });

    test(`${name}: a wrong size and a format the catalog does not know are refused`, async () => {
      const file = await stored();
      const wrongSize = await refusedWith(core.media[name](await inputOf({ ...file, bytes: file.bytes + 1 })));
      assert.equal(wrongSize.code, 'FILE_STORED_DIFFERENT');
      const notImage = await refusedWith(core.media[name](await inputOf({ ...file, ext: 'pdf' })));
      assert.equal(notImage.code, 'MEDIA_KIND_UNSUPPORTED');
    });
  }

  test('bytes without their receipt, as after a storage move, are checked again and get one', async () => {
    const file = await stored(31, 17);
    const { store } = await t.runtime.siteSettings('a');
    await bucketAdmin(store).remove([`file-facts/v1/${file.sha256}.json`]);
    const { item } = await core.media.create({ site: 'a', request: newRequest(), path: 'stored/no-receipt', file });
    assert.deepEqual([item.versions[0].width, item.versions[0].height], [31, 17]);
    assert.deepEqual(await imageFactsOf(openStore(store), file), { width: 31, height: 17, frames: 1 });
  });
});

describe('the list', () => {
  const paths = ({ items }) => items.map(({ path }) => path);
  before(async () => {
    await created('list/roads/winter', { alt: { en: 'Snow', de: 'Schnee' }, tags: ['season', 'road'] });
    await created('list/roads/summer', { title: 'Heat', tags: ['season'] });
    await created('list/signs/stop', { tags: ['road'] });
    await created('list-other');
  });

  const FILTERS = [
    ['a folder with its subfolders', { folder: 'list' }, ['list/roads/summer', 'list/roads/winter', 'list/signs/stop']],
    ['a subfolder', { folder: 'list/signs' }, ['list/signs/stop']],
    ['a text in an alt of one language', { query: 'SCHNEE' }, ['list/roads/winter']],
    ['a text in a title', { folder: 'list', query: 'heat' }, ['list/roads/summer']],
    ['every tag asked for', { folder: 'list', tags: ['road', 'season'] }, ['list/roads/winter']],
    ['nothing', { folder: 'list', query: 'no such text' }, []],
  ];
  for (const [name, filter, expected] of FILTERS) {
    test(`by ${name}`, async () => {
      const found = await core.media.list({ site: 'a', ...filter });
      assert.deepEqual([paths(found), found.total, found.cursor], [expected, expected.length, null]);
    });
  }

  test('a page at a time, with a cursor that belongs to its filters', async () => {
    const asked = { site: 'a', folder: 'list', limit: 2 };
    const first = await core.media.list(asked);
    const rest = await core.media.list({ ...asked, cursor: first.cursor });
    assert.deepEqual([...paths(first), ...paths(rest)], paths(await core.media.list({ site: 'a', folder: 'list' })));
    assert.deepEqual([first.total, rest.total, rest.cursor], [3, 3, null]);
    for (const other of [{ folder: undefined }, { site: 'b' }, { cursor: 'bm90IG91cnM' }]) {
      const foreign = core.media.list({ ...asked, cursor: first.cursor, ...other });
      assert.equal((await refusedWith(foreign)).code, 'CURSOR_INVALID', JSON.stringify(other));
    }
  });

  test('the newest version first, a page at a time, with folder, tag and text', async () => {
    // Made in this order, a second apart: the time of a version is that of its request.
    const base = Date.now() - 60_000;
    const requestAt = (second) => newRequestId(requestTime(new Date(base + second * 1000)));
    const make = async (at, second, more = {}) => {
      const input = { site: 'a', request: requestAt(second), path: `order/${at}`, file: await stored(), ...more };
      return (await core.media.create(input)).item;
    };
    const b = await make('b', 1, { tags: ['kept'] });
    await make('d', 2, { tags: ['kept'] });
    await make('a', 3, { tags: ['kept'] });
    await make('c', 3);
    const asked = { site: 'a', folder: 'order', order: 'newest' };
    assert.deepEqual(paths(await core.media.list(asked)), ['order/a', 'order/c', 'order/d', 'order/b']);
    const change = (item, second) => ({ site: 'a', request: requestAt(second), item: `~${item.id}`, rev: item.rev });
    const edited = (await core.media.edit({ ...change(b, 4), title: 'Another title' })).item;
    const renamed = (await core.media.move({ ...change(edited, 5), to: 'order/e' })).item;
    const oldest = ['order/a', 'order/c', 'order/d', 'order/e'];
    assert.deepEqual(paths(await core.media.list(asked)), oldest, 'new words or a new name are no new version');

    const one = await core.media.list({ ...asked, limit: 1 });
    const two = await core.media.list({ ...asked, limit: 1, cursor: one.cursor });
    const three = await core.media.list({ ...asked, limit: 1, cursor: two.cursor });
    const singly = [one, two, three].flatMap(paths);
    assert.deepEqual(singly, ['order/a', 'order/c', 'order/d'], 'a page may end between two of one second');
    const first = await core.media.list({ ...asked, limit: 2 });
    assert.deepEqual([paths(first), first.total], [['order/a', 'order/c'], 4]);
    await core.media.addVersion({ ...change(renamed, 6), file: await stored() });
    await make('f', 7);
    const rest = await core.media.list({ ...asked, limit: 2, cursor: first.cursor });
    assert.deepEqual(
      [paths(rest), rest.cursor],
      [['order/d'], null],
      'what became newer meanwhile comes first, not again',
    );
    const now = ['order/f', 'order/e', 'order/a', 'order/c', 'order/d'];
    assert.deepEqual(paths(await core.media.list(asked)), now);
    assert.deepEqual(paths(await core.media.list({ ...asked, tags: ['kept'] })), ['order/e', 'order/a', 'order/d']);
    assert.deepEqual(paths(await core.media.list({ ...asked, query: 'another title' })), ['order/e']);
    assert.deepEqual(paths(await core.media.list({ ...asked, order: 'path' })), [...now].sort());
    for (const other of [{ order: 'path' }, { order: undefined }, { withoutAlt: true }]) {
      const foreign = core.media.list({ ...asked, limit: 2, cursor: first.cursor, ...other });
      assert.equal((await refusedWith(foreign)).code, 'CURSOR_INVALID', JSON.stringify(other));
    }
  });

  test('without an alt text: nobody said it in any language, nor that the picture is decoration', async () => {
    const texts = {
      never: undefined,
      'no-language': {},
      text: 'A road.',
      'one-of-two': { en: 'A road.', ka: '' },
      decoration: '',
      'decoration-in-two': { en: '', ka: '' },
    };
    for (const [name, alt] of Object.entries(texts)) {
      await created(`alt/${name}`, alt === undefined ? {} : { alt });
    }
    const asked = { site: 'a', folder: 'alt', withoutAlt: true };
    const found = await core.media.list(asked);
    assert.deepEqual([paths(found), found.total], [['alt/never', 'alt/no-language'], 2]);
    const first = await core.media.list({ ...asked, limit: 1 });
    const rest = await core.media.list({ ...asked, limit: 1, cursor: first.cursor });
    assert.deepEqual([...paths(first), ...paths(rest)], ['alt/never', 'alt/no-language']);
    const input = { site: 'a', folder: 'alt', withoutAlt: false };
    assert.equal((await refusedWith(core.media.list(input))).category, 'invalid');
  });

  test('only an edit of the alt text changes it: nothing else makes a picture decoration', async () => {
    for (const [name, alt] of [
      ['never', undefined],
      ['taken-away', {}],
    ]) {
      const { item } = await created(`kept-alt/${name}`, { tags: ['a'], ...(alt === undefined ? {} : { alt }) });
      const expected = alt ?? null;
      assert.deepEqual(item.alt, expected);
      const titled = (await core.media.edit({ ...change(item), title: 'Another' })).item;
      const tagged = (await core.media.edit({ ...change(titled), tags: [] })).item;
      const moved = (await core.media.move({ ...change(tagged), to: `kept-alt/${name}-moved` })).item;
      const replaced = (await core.media.addVersion({ ...change(moved), file: await stored() })).item;
      for (const each of [titled, tagged, moved, replaced]) assert.deepEqual(each.alt, expected);
    }
    const { item } = await created('kept-alt/described', { alt: 'A road.' });
    await core.media.edit({ ...change(item), alt: {} });
    const missing = await core.media.list({ site: 'a', folder: 'kept-alt', withoutAlt: true });
    assert.equal(missing.total, 3, 'a map without a language takes the description away');
  });

  /** Tags of the most a list takes, whose text grows most when it is written as JSON. */
  const WIDE = {
    'one letter': (n) => `${n}`.padEnd(100, 'x'),
    'several bytes a letter': (n) => `${n}`.padEnd(100, '\u{10d0}'),
    'letters JSON escapes': (n) => `${n}`.padEnd(100, '"\\'),
  };
  for (const [name, tagOf] of Object.entries(WIDE)) {
    test(`gives a cursor it takes for the longest filters, of ${name}`, async () => {
      const tags = Array.from({ length: 100 }, (_, n) => tagOf(n));
      const folder = `wide/${name.replaceAll(' ', '-').toLowerCase()}`;
      for (const each of ['one', 'two']) await created(`${folder}/${each}`, { tags });
      const asked = { site: 'a', folder, tags, limit: 1 };
      const first = await core.media.list(asked);
      const rest = await core.media.list({ ...asked, cursor: first.cursor });
      assert.deepEqual([paths(first), paths(rest)], [[`${folder}/one`], [`${folder}/two`]]);
    });
  }

  test('of a site without a catalog is empty, and makes none', async () => {
    assert.deepEqual(await core.media.list({ site: 'b' }), { items: [], total: 0, cursor: null });
    assert.equal((await refusedWith(core.media.get({ site: 'b', item: 'any' }))).code, 'MEDIA_ITEM_UNKNOWN');
  });
});
