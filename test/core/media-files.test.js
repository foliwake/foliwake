// Files of every kind through core and HTTP, as a client adds them (src/core/media, docs/contracts/media-catalog.md
// §11): uploaded for the catalog, planned, named, given versions and read back. The caller says whether a file is of a
// format the catalog knows or only downloaded, and what its author called it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { openStore } from '../../dist/store/index.js';
import { indexedFile } from '../files/indexed-helpers.js';
import { fileOf, mediaSites, newRequest, png, refusedWith } from './media-site.js';

const PDF = Buffer.from('%PDF-1.7 the first manual');
const WAY_OUT = /name it with ext "fwdl" and original "\w+"/;

let t;
let core;
before(async () => {
  t = await mediaSites();
  core = t.author;
});
after(() => t?.close());

const send = (bytes, ext) => t.upload('a', bytes, ext, 'media/files');
const mp3 = (text) => Buffer.from(`ID3 ${text}`);
const create = (path, file, more = {}) => core.media.create({ site: 'a', request: newRequest(), path, file, ...more });
const planOf = async (path, file) => (await core.media.createPlan({ site: 'a', files: [{ path, file }] })).files[0];
const change = ({ id, rev }) => ({ site: 'a', request: newRequest(), item: `~${id}`, rev });
const read = (id, n = 1) =>
  fetch(`${t.api.base}/api/sites/a/media/items/${id}/versions/${n}`, {
    headers: { authorization: `Bearer ${t.key}` },
  });

describe('each kind', () => {
  const KINDS = {
    file: [PDF, 'fwdl', { original: 'pdf' }, 'pdf'],
    audio: [mp3('a greeting'), 'mp3', {}, 'mp3'],
    text: [Buffer.from('a,b\n1,2\n'), 'csv', {}, 'csv'],
    geojson: [Buffer.from('{"type":"FeatureCollection","features":[]}'), 'geojson', {}, 'geojson'],
    indexed: [indexedFile({ records: 5, payloadBytes: 20 }), 'fwix', {}, 'fwix'],
  };
  for (const [kind, [content, ext, more, extension]] of Object.entries(KINDS)) {
    test(`${kind}: sent, planned, named and read back, on a site without the files setting`, async () => {
      const path = `kinds/${kind}`;
      const bytes = await content;
      const file = { ...(await send(bytes, ext)), ...more };
      assert.equal((await planOf(path, file)).outcome, 'new');
      const { outcome, item } = await create(path, file, { title: 'One', tags: ['x'] });
      assert.deepEqual([outcome, item.kind, item.title, item.tags], ['created', kind, 'One', ['x']]);
      const [version] = item.versions;
      assert.deepEqual([version.ext, version.original, version.bytes], [ext, more.original ?? null, bytes.length]);
      const response = await read(item.id);
      assert.equal(response.headers.get('content-disposition'), `attachment; filename="${kind}-v1.${extension}"`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      assert.equal((await planOf(path, file)).outcome, 'unchanged');
      assert.equal((await create(path, file)).outcome, 'unchanged');
    });
  }

  test('a file that fails its check as an MP3 is an item once the caller asks for a download', async () => {
    const broken = Buffer.from('no recording at all');
    const file = fileOf(broken, 'mp3');
    const headers = { authorization: `Bearer ${t.key}` };
    const at = `${t.api.base}/api/sites/a/media/files/${file.sha256}.mp3`;
    const refused = await fetch(at, { method: 'PUT', headers, body: broken });
    const { error } = await refused.json();
    assert.deepEqual([refused.status, error.code], [422, 'CONTENT_DATA_INVALID']);
    assert.match(error.message, /original "mp3"/);
    const kept = { ...(await send(broken, 'fwdl')), original: 'mp3' };
    const { item } = await create('kinds/broken', kept);
    assert.deepEqual([item.kind, item.versions[0].original], ['file', 'mp3']);
  });
});

describe('what a caller says of a file', () => {
  test('a format the catalog does not know is refused with the way out, also in a plan', async () => {
    const file = fileOf(PDF, 'pdf');
    const { code, message } = await refusedWith(create('said/pdf', file));
    assert.equal(code, 'MEDIA_KIND_UNSUPPORTED');
    assert.match(message, WAY_OUT);
    assert.deepEqual((await planOf('said/pdf', file)).problem, { code, message });
  });

  test('original is told of a download, and of nothing else', async () => {
    const [bare, extra] = [fileOf(PDF, 'fwdl'), { ...fileOf(PDF, 'mp3'), original: 'mp3' }];
    for (const file of [bare, extra]) {
      assert.equal((await refusedWith(create('said/original', file))).code, 'MEDIA_FILE_INVALID');
      assert.equal((await planOf('said/original', file)).problem.code, 'MEDIA_FILE_INVALID');
    }
    for (const original of ['.pdf', 'PDF', '', 'tar.gz', 'x'.repeat(17)]) {
      const { code } = await refusedWith(create('said/original', { ...bare, original }));
      assert.equal(code, 'INVALID_INPUT', original);
    }
  });

  test('a file over the limit of its format is refused by the plan with the way out', async () => {
    const { problem } = await planOf('said/large', { ...fileOf(PDF, 'mp3'), bytes: 300 * 1024 * 1024 });
    assert.equal(problem.code, 'CONTENT_DATA_TOO_LARGE');
    assert.match(problem.message, WAY_OUT);
    const largest = { ...fileOf(Buffer.from('a film'), 'fwdl'), original: 'mp4' };
    assert.equal((await planOf('said/large', { ...largest, bytes: 5_000_000_000 })).outcome, 'new');
    assert.equal((await planOf('said/large', { ...largest, bytes: 5_000_000_001 })).outcome, 'refused');
  });
});

describe('versions', () => {
  test('a new version is of the kind of its item, whatever its original', async () => {
    const first = { ...(await send(Buffer.from('%PDF one'), 'fwdl')), original: 'pdf' };
    const { item } = await create('versions/manual', first);
    const second = { ...(await send(Buffer.from('PK two'), 'fwdl')), original: 'zip' };
    const { item: changed } = await core.media.addVersion({ ...change(item), file: second });
    assert.deepEqual(
      changed.versions.map(({ n, original }) => [n, original]),
      [
        [1, 'pdf'],
        [2, 'zip'],
      ],
    );
    const others = [await send(mp3('no manual'), 'mp3'), await t.upload('a', await png(5, 5, { r: 1, g: 2, b: 3 }))];
    for (const file of others) {
      const refused = await refusedWith(core.media.addVersion({ ...change(changed), file }));
      assert.equal(refused.code, 'CATALOG_KIND_DIFFERS');
    }
    const { rev } = await core.media.get({ site: 'a', item: 'versions/manual' });
    assert.equal(rev, changed.rev, 'nothing was written');
  });

  test('the same bytes under another original are another file to the item, and a copy to other items', async () => {
    const stored = await send(Buffer.from('bytes of two names'), 'fwdl');
    const { item } = await create('versions/first', { ...stored, original: 'bin' });
    const corrected = await core.media.addVersion({ ...change(item), file: { ...stored, original: 'dat' } });
    assert.deepEqual([corrected.outcome, corrected.item.versions[1].original], ['changed', 'dat']);
    const copy = { ...stored, original: 'txt' };
    assert.equal((await planOf('versions/second', copy)).outcome, 'duplicate');
    assert.equal((await refusedWith(create('versions/second', copy))).code, 'MEDIA_DUPLICATE');
    assert.equal((await create('versions/second', copy, { allowDuplicate: true })).outcome, 'created');
  });
});

describe('a file is named only once it is accepted', () => {
  /** A stored object that says it has so many bytes, without them: nothing may read it within the request. */
  async function storedAs(bytes, ext) {
    const { store: config } = await t.runtime.siteSettings('a');
    const file = { ...fileOf(Buffer.from(`${ext} ${bytes}`), ext), bytes: 65 * 1024 * 1024 };
    await openStore(config).putCreateOnly(`media/${file.sha256}.${ext}`, Buffer.alloc(file.bytes));
    return file;
  }

  for (const [ext, more] of Object.entries({ fwdl: { original: 'mp4' }, fwix: {} })) {
    test(`a large ${ext} file without its receipt is not, and nothing reads it under the lease`, async () => {
      const file = { ...(await storedAs(ext.length, ext)), ...more };
      const refused = await refusedWith(create(`accepted/${ext}`, file));
      assert.deepEqual([refused.code, refused.category], ['MEDIA_FILE_NOT_VERIFIED', 'conflict']);
    });
  }

  test('one that was never sent is not', async () => {
    const refused = await refusedWith(
      create('accepted/none', { ...fileOf(Buffer.from('?'), 'fwdl'), original: 'pdf' }),
    );
    assert.equal(refused.code, 'MEDIA_FILE_NOT_STORED');
  });
});
