// Videos in the media catalog (docs/contracts/media-catalog.md §3, §8): taken only on a site that names them in
// `files.allow`, with the third schema of the journal for their versions alone; and an mp4 that is there already as a
// file to download stays one, with its name, its headers and its versions.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { ftyp, moov, smallVideo, track } from '../helpers/video.js';
import { openStore } from '../../dist/store/index.js';
import { tipOf } from '../catalog/journal-helpers.js';
import { fileOf, mediaSites, newRequest, refusedWith } from './media-site.js';

const T = { timeout: 120_000 };
const WAY_OUT = /upload it with the extension "fwdl" and name it with ext "fwdl" and original "mp4"\.$/;

let t;
let media;
before(async () => {
  t = await mediaSites({ ids: ['a', 'b', 'c'], files: { a: { allow: ['video'] }, b: {}, c: { allow: ['video'] } } });
  ({ media } = t.author);
}, T);
after(() => t?.close());

const schemaAtTip = async (site) => {
  const { store } = await t.runtime.siteSettings(site);
  return (await tipOf(openStore(store))).entry.schema;
};
const send = (site, bytes, ext) => t.upload(site, bytes, ext, 'media/files');
const put = async (site, bytes, ext) => {
  const response = await fetch(`${t.api.base}/api/sites/${site}/media/files/${fileOf(bytes, ext).sha256}.${ext}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${t.key}` },
    body: bytes,
  });
  return { status: response.status, ...(await response.json()) };
};
const create = (site, path, file, more = {}) => media.create({ site, request: newRequest(), path, file, ...more });
const on = ({ id, rev }) => ({ site: 'a', request: newRequest(), item: `~${id}`, rev });
const read = (site, id, n = 1) =>
  fetch(`${t.api.base}/api/sites/${site}/media/items/${id}/versions/${n}`, {
    headers: { authorization: `Bearer ${t.key}` },
  });

describe('a site that does not name videos', T, () => {
  test('refuses one at every step, before a byte is stored, and says both ways on', async () => {
    const bytes = smallVideo('not here');
    const sent = await put('b', bytes, 'mp4');
    assert.deepEqual([sent.status, sent.error.code], [422, 'FILE_KIND_NOT_ALLOWED']);
    assert.match(sent.error.message, /"files\.allow" of the site does not name "video"/);
    assert.match(sent.error.message, WAY_OUT);
    const refused = await refusedWith(create('b', 'films/none', fileOf(bytes, 'mp4')));
    assert.deepEqual([refused.code, refused.category], ['FILE_KIND_NOT_ALLOWED', 'refused']);
    const plan = await media.createPlan({ site: 'b', files: [{ path: 'films/none', file: fileOf(bytes, 'mp4') }] });
    assert.equal(plan.files[0].problem.code, 'FILE_KIND_NOT_ALLOWED');
  });

  test('takes the same bytes as a file to download, in an entry that older engines read', async () => {
    const bytes = smallVideo('kept');
    const { item } = await create('b', 'films/kept', { ...(await send('b', bytes, 'fwdl')), original: 'mp4' });
    assert.deepEqual([item.kind, item.versions[0].ext, item.versions[0].original], ['file', 'fwdl', 'mp4']);
    assert.equal(await schemaAtTip('b'), 'catalog-entry/2');
  });
});

describe('a site that names videos', T, () => {
  let film;

  test('takes one, and lists it as a video', async () => {
    const bytes = smallVideo('first');
    ({ item: film } = await create('a', 'films/turn', await send('a', bytes, 'mp4')));
    assert.deepEqual([film.kind, film.versions[0].ext, film.versions[0].original], ['video', 'mp4', null]);
    assert.equal(await schemaAtTip('a'), 'catalog-entry/3');
    const { items } = await media.list({ site: 'a', kind: 'video' });
    assert.deepEqual(
      items.map(({ path }) => path),
      ['films/turn'],
    );
    const answer = await read('a', film.id);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('content-type'), 'application/octet-stream', 'to be saved, as every file');
    assert.equal(answer.headers.get('content-disposition'), 'attachment; filename="turn-v1.mp4"');
    assert.ok(Buffer.from(await answer.arrayBuffer()).equals(bytes));
  });

  test('its words, its name and the trash are entries that older schemas say', async () => {
    const steps = [
      [(item) => media.edit({ ...on(item), title: 'The turn' }), 'catalog-entry/1'],
      [(item) => media.move({ ...on(item), to: 'films/left-turn' }), 'catalog-entry/1'],
      [(item) => media.trash(on(item)), 'catalog-entry/2'],
      [(item) => media.restore(on(item)), 'catalog-entry/2'],
      [
        async (item) => media.addVersion({ ...on(item), file: await send('a', smallVideo('second'), 'mp4') }),
        'catalog-entry/3',
      ],
    ];
    for (const [change, schema] of steps) {
      ({ item: film } = await change(film));
      assert.equal(await schemaAtTip('a'), schema);
    }
    assert.equal(film.versions.length, 2);
  });

  test('refuses what is no video, with the way out', async () => {
    const sound = Buffer.concat([ftyp(), moov(track('soun'))]);
    for (const bytes of [Buffer.from('a film'), sound, smallVideo('cut').subarray(0, -1)]) {
      const { status, error } = await put('a', bytes, 'mp4');
      assert.deepEqual([status, error.code], [422, 'CONTENT_DATA_INVALID']);
      assert.match(error.message, WAY_OUT);
    }
  });
});

test('the same bytes as a video and as a file are copied to another site as what each is', T, async () => {
  const bytes = smallVideo('of both kinds');
  const video = await send('a', bytes, 'mp4');
  await create('a', 'both/played', video);
  await create('a', 'both/saved', { ...(await send('a', bytes, 'fwdl')), original: 'mp4' }, { allowDuplicate: true });
  // What an export writes down and an import sends: the facts and the bytes of each current version.
  const listed = (await media.list({ site: 'a', folder: 'both' })).items;
  for (const { id, path, current } of listed) {
    const copy = Buffer.from(await (await read('a', id)).arrayBuffer());
    assert.ok(copy.equals(bytes));
    const file = await send('c', copy, current.ext);
    const original = current.original === null ? {} : { original: current.original };
    await create('c', path, { ...file, ...original }, { allowDuplicate: true });
  }
  const factsOf = ({ path, kind, current: { sha256, ext, original } }) => [path, kind, ext, original, sha256];
  const { items } = await media.list({ site: 'c' });
  assert.deepEqual(items.map(factsOf), listed.map(factsOf));
  assert.deepEqual(
    items.map(({ kind }) => kind),
    ['video', 'file'],
  );
});

describe('an mp4 that is there already as a file to download', T, () => {
  const bytes = smallVideo('since long');
  let kept;
  before(async () => {
    const file = { ...(await send('a', bytes, 'fwdl')), original: 'mp4' };
    ({ item: kept } = await create('a', 'films/old', file));
  });

  test('stays one: its kind, its headers and its name', async () => {
    assert.equal(kept.kind, 'file');
    const answer = await read('a', kept.id);
    assert.equal(answer.headers.get('content-type'), 'application/octet-stream');
    assert.match(answer.headers.get('content-disposition'), /^attachment; filename="old-v1\.mp4"$/);
  });

  test('takes a further file as such, and no video', async () => {
    const video = await send('a', bytes, 'mp4');
    assert.equal((await refusedWith(media.addVersion({ ...on(kept), file: video }))).code, 'CATALOG_KIND_DIFFERS');
    const next = { ...(await send('a', smallVideo('newer'), 'fwdl')), original: 'mp4' };
    ({ item: kept } = await media.addVersion({ ...on(kept), file: next }));
    assert.deepEqual([kept.kind, kept.versions.length], ['file', 2]);
  });

  test('keeps its name, in the trash too; the video goes beside it', async () => {
    const video = await send('a', bytes, 'mp4');
    const outcome = async (path) => (await media.createPlan({ site: 'a', files: [{ path, file: video }] })).files[0];
    assert.notEqual((await outcome('films/old')).outcome, 'new');
    ({ item: kept } = await media.trash(on(kept)));
    assert.equal((await outcome('films/old')).outcome, 'trashed');
    const { item } = await create('a', 'films/old-played', video, { allowDuplicate: true });
    assert.equal(item.kind, 'video');
  });
});
