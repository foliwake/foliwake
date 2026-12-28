// A catalog that holds other files beside pictures (src/core/media): what lists, names, facts and the trash say of
// them, and how the file of a version is read. Nothing here adds one: the items are put into the journal.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { CATALOG_KINDS } from '../../dist/catalog/index.js';
import { assertPolicy } from '../helpers/download-site.js';
import { mediaSites, newRequest, placed, png, refusedWith } from './media-site.js';

const PDF = Buffer.from('%PDF-1.7 a manual');
const MP3 = Buffer.from('ID3 a recording');

let t;
let core;
let manual;
let recording;
let picture;
before(async () => {
  t = await mediaSites();
  core = t.author;
  manual = await placed(t, 'mixed/engine', PDF, { original: 'pdf' });
  recording = await placed(t, 'mixed/greeting', MP3, { ext: 'mp3' });
  const file = await t.upload('a', await png(40, 30, { r: 9, g: 9, b: 9 }));
  ({ item: picture } = await core.media.create({ site: 'a', request: newRequest(), path: 'mixed/photo', file }));
});
after(() => t?.close());

const read = (id, n = 1) =>
  fetch(`${t.api.base}/api/sites/a/media/items/${id}/versions/${n}`, {
    headers: { authorization: `Bearer ${t.key}` },
  });

test('a list has every kind, each with its format, and what its author called it', async () => {
  const { items } = await core.media.list({ site: 'a' });
  assert.deepEqual(
    items.map(({ path, kind, current: { ext, original, bytes } }) => [path, kind, ext, original, bytes]),
    [
      ['mixed/engine', 'file', 'fwdl', 'pdf', PDF.length],
      ['mixed/greeting', 'audio', 'mp3', null, MP3.length],
      ['mixed/photo', 'image', 'png', null, picture.versions[0].bytes],
    ],
  );
});

test('a list is narrowed by any kind the catalog has', async () => {
  const pathsOf = async (kind) => (await core.media.list({ site: 'a', kind })).items.map(({ path }) => path);
  const expected = { image: ['mixed/photo'], audio: ['mixed/greeting'], file: ['mixed/engine'] };
  for (const kind of CATALOG_KINDS.keys()) assert.deepEqual(await pathsOf(kind), expected[kind] ?? [], kind);
  assert.equal((await refusedWith(pathsOf('hologram'))).code, 'INVALID_INPUT');
});

test('only a picture can lack an alt text, and only pictures are suggested for a name', async () => {
  const { items } = await core.media.list({ site: 'a', withoutAlt: true });
  assert.deepEqual(
    items.map(({ path }) => path),
    ['mixed/photo'],
  );
  const names = ['mixed/engime', 'mixed/photp', 'mixed/engine'];
  const { names: answers } = await core.media.resolve({ site: 'a', names, versions: true });
  assert.deepEqual(
    answers.map(({ near }) => near),
    [[], ['mixed/photo'], []],
  );
  const { item } = answers[2];
  assert.deepEqual([item.kind, item.size, item.current.original], ['file', null, 'pdf']);
});

test('an item says the kind and the original of its versions, and no size of a picture', async () => {
  const { kind, versions } = await core.media.get({ site: 'a', item: 'mixed/engine' });
  const [{ original, width, height }] = versions;
  assert.deepEqual([kind, original, width, height], ['file', 'pdf', null, null]);
});

test('it is renamed, described, put in the trash and restored as a picture is', async () => {
  const { id } = await placed(t, 'mixed/passing', Buffer.from('any bytes'), { original: 'zip' });
  const change = async () => ({
    ...{ site: 'a', request: newRequest(), item: `~${id}` },
    rev: (await core.media.get({ site: 'a', item: `~${id}` })).rev,
  });
  await core.media.edit({ ...(await change()), title: 'Passing', tags: ['x'] });
  await core.media.move({ ...(await change()), to: 'mixed/passed' });
  const { item } = await t.operator.media.trash(await change());
  assert.deepEqual([item.state, item.path, item.title], ['trashed', 'mixed/passed', 'Passing']);
  assert.equal((await core.media.restore(await change())).item.state, 'active');
  await t.operator.media.trash(await change());
});

describe('the file of a version', () => {
  test('comes as it is, with the policy of downloads and a name made of its path', async () => {
    const expected = [
      [manual.id, PDF, 'engine-v1.pdf'],
      [recording.id, MP3, 'greeting-v1.mp3'],
    ];
    for (const [id, bytes, name] of expected) {
      const response = await read(id);
      assert.equal(response.status, 200, name);
      const headers = Object.fromEntries(response.headers);
      assert.equal(headers['content-disposition'], `attachment; filename="${name}"`);
      assertPolicy({ headers: { ...headers, 'content-disposition': 'attachment' } }, name);
      assert.deepEqual([headers['cache-control'], headers['content-length']], ['no-store', `${bytes.length}`]);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
  });

  test('comes in parts too, with a sign-in key, and is read with GET only', async () => {
    const at = `${t.api.base}/api/sites/a/media/items/${recording.id}/versions/1`;
    const headers = { authorization: `Bearer ${t.key}`, range: 'bytes=4-' };
    const part = await fetch(at, { headers });
    assert.deepEqual([part.status, await part.text()], [206, 'a recording']);
    assert.equal(part.headers.get('content-range'), `bytes 4-${MP3.length - 1}/${MP3.length}`);
    const player = { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'audio', 'x-foliwake-player': '1' };
    const asPlayer = await fetch(at, { headers: { ...headers, ...player } });
    assert.equal(asPlayer.headers.get('content-type'), 'application/octet-stream', 'a key is no player');
    const beyond = await fetch(at, { headers: { ...headers, range: 'bytes=99-' } });
    assert.deepEqual([beyond.status, beyond.headers.get('content-range')], [416, `bytes */${MP3.length}`]);
    assert.equal((await fetch(at, { headers: { range: 'bytes=4-' } })).status, 401);
    const head = await fetch(at, { method: 'HEAD', headers });
    assert.deepEqual([head.status, head.headers.get('allow')], [400, 'GET']);
  });

  const LOST = {
    'is not in the storage': null,
    'has another size there': Buffer.from('short'),
    'has other bytes there': Buffer.from('%PDF-1.7 a MANUAL, number X'),
  };
  for (const [name, stored] of Object.entries(LOST)) {
    test(`one that ${name} is missing: 404, without its key`, async () => {
      const bytes = Buffer.from(`%PDF-1.7 a manual, number ${stored === null ? 1 : stored.length % 10}`);
      const path = `lost/${name.replaceAll(' ', '-')}`;
      const { id, file } = await placed(t, path, bytes, { original: 'pdf', stored });
      const response = await read(id);
      const text = await response.text();
      assert.deepEqual([response.status, JSON.parse(text).error.code], [404, 'MEDIA_ORIGINAL_MISSING']);
      assert.ok(!text.includes(file.sha256));
    });
  }
});
