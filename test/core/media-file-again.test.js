// A file of the media catalog that the storage lost, sent again: the upload path asks the storage for the object, not
// the catalog or the receipt, so the same bytes are stored again at their place and no item changes. The dashboard's
// PUT of a picture and the uploads of the command line (the batch check) go this way.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { openStore } from '../../dist/store/index.js';
import { fileOf, mediaSites, newRequest, png } from './media-site.js';

let t;
let store;
let config;

before(async () => {
  t = await mediaSites({ ids: ['a'] });
  config = (await t.runtime.siteSettings('a')).store;
  store = openStore(config);
});
after(async () => {
  await t?.close();
});

/** The storage loses one object; its receipt stays. */
const lose = (key) => bucketAdmin(config).remove([key]);

const request = (method, path, body) =>
  fetch(new URL(path, t.api.base), {
    method,
    headers: { authorization: `Bearer ${t.key}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
    body,
  }).then(async (response) => ({ status: response.status, json: await response.json() }));

const createItem = async (path, file) =>
  (await t.operator.media.create({ site: 'a', request: newRequest(), path, file, alt: 'x' })).item;
const itemNow = (item) => t.operator.media.get({ site: 'a', item: `~${item.id}` });

test('a picture: the same PUT stores it again and says so; a second one says it was there', async () => {
  const bytes = await png(40, 20, { r: 5, g: 5, b: 5 });
  const file = await t.upload('a', bytes);
  const item = await createItem('signs/stop', file);
  const key = `private/${file.sha256}.png`;
  await lose(key);
  const put = () => request('PUT', `/api/sites/a/files/${file.sha256}.png`, bytes);
  assert.deepEqual((await put()).json, { status: 'present', created: true });
  assert.deepEqual((await store.get(key)).body, bytes);
  assert.deepEqual((await put()).json, { status: 'present', created: false });
  assert.deepEqual(await itemNow(item), item, 'the item is as it was, at the same revision');
});

test('a recording: the batch check answers `missing` for a file the catalog has, and takes it again', async () => {
  const bytes = Buffer.from('ID3-the talk of the town');
  const file = fileOf(bytes, 'mp3');
  const ask = async () => {
    const objects = [{ sha256: file.sha256, bytes: file.bytes, ext: 'mp3' }];
    const answer = await request(
      'POST',
      '/api/sites/a/media/files/batch',
      JSON.stringify({ operation: 'upload', objects }),
    );
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    return answer.json.objects[0];
  };
  await t.upload('a', bytes, 'mp3', 'media/files');
  const item = await createItem('voice/talk', file);
  assert.equal((await ask()).status, 'present');
  await lose(`media/${file.sha256}.mp3`);
  const missing = await ask();
  assert.equal(missing.status, 'missing');
  const sent = await request('PUT', new URL(missing.upload.href).pathname, bytes);
  assert.deepEqual(sent.json, { status: 'present', created: true });
  assert.equal((await ask()).status, 'present');
  assert.deepEqual(await itemNow(item), item);
});
