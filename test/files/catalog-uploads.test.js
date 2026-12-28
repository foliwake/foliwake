// Uploads for the media catalog (`/api/sites/<site>/media/files/…`, docs/contracts/files-api.md "Files of the media
// catalog"): judged by the rules of the catalog at every step and never by those of sources; what a file has to be, and
// how a refusal names the way out; pictures and files of any content in parts.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { uploadFile } from '../../dist/files/upload/client.js';
import { fileCeilingsOf } from '../../dist/sites/file-limits.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { smallVideo, stretched } from '../helpers/video.js';
import { animated, factsOf, noisy, receiptOf } from './originals-helpers.js';
import { AUTHOR, MiB, localFile, mp3Bytes, request, sha256Of, startUploadApi, writesOf } from './upload-helpers.js';

const DOWNLOAD_MAX = 5_000_000_000;
const PDF = Buffer.from('%PDF-1.7 a manual');
const BROKEN_MP3 = Buffer.from('this is no recording');
const WAY_OUT = /upload it with the extension "fwdl" and name it with ext "fwdl" and original "(\w+)"\.$/;

describe('uploads for the media catalog', { timeout: 120_000 }, () => {
  let t;
  let store;
  let clock;
  before(async () => (t = await startUploadApi({ now: () => clock })));
  after(() => t?.close());
  beforeEach(() => {
    clock = Date.now();
    store = createMemoryStore();
    t.use(store, null);
  });

  const at = (route) => `${t.api.base}/api/sites/acme/media/files/${route}`;
  const declaredOf = (bytes, ext) => ({ sha256: sha256Of(bytes), bytes: bytes.length, ext });
  const catalogClient = (more = {}) => t.client(t.ownerKey, { purpose: 'catalog', pollMs: 5, ...more });

  async function batch(objects, operation = 'upload') {
    const headers = { 'content-type': 'application/json' };
    const body = JSON.stringify({ operation, objects });
    const response = await request(t, at('batch'), { method: 'POST', headers, body });
    assert.equal(response.status, 200);
    return (await response.json()).objects;
  }

  async function put(bytes, ext, { route = at, token } = {}) {
    const where = route(`${sha256Of(bytes)}.${ext}`);
    const response = await request(t, where, { method: 'PUT', body: bytes, ...(token ? { token } : {}) });
    return { status: response.status, ...(await response.json()) };
  }

  const SITES = {
    'a site without the files setting': null,
    'a site that allows no text files': resolveDataSettings({ files: {} }),
  };
  for (const [name, settings] of Object.entries(SITES)) {
    test(`${name} takes every kind, and its sources take none of it`, async () => {
      t.use(store, settings);
      const files = [
        [PDF, 'fwdl'],
        [mp3Bytes(2000), 'mp3'],
        [Buffer.from('a,b\n1,2\n'), 'csv'],
        [await noisy(20, 20).png().toBuffer(), 'png'],
      ];
      for (const [bytes, ext] of files) {
        const [missing] = await batch([declaredOf(bytes, ext)]);
        assert.deepEqual(missing.upload, { href: at(`${sha256Of(bytes)}.${ext}`), method: 'PUT' });
        assert.deepEqual(await put(bytes, ext), { status: 'present', created: true });
        assert.equal((await batch([declaredOf(bytes, ext)]))[0].status, 'present');
        const key = `${ext === 'png' ? 'private' : 'media'}/${sha256Of(bytes)}.${ext}`;
        assert.ok(store.keys().includes(key), key);
        const receipt = await receiptOf(store, sha256Of(bytes));
        assert.deepEqual([receipt.bytes, receipt.checked[0].format], [bytes.length, ext]);
      }
      const others = await Promise.all(
        [PDF, files[2][0]].map((bytes, i) => askedAsSourceOf(bytes, ['fwdl', 'csv'][i])),
      );
      for (const answer of others) assert.equal(answer.status, 'refused');
    });
  }

  async function askedAsSourceOf(bytes, ext) {
    const response = await request(t, 'batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'check', objects: [declaredOf(bytes, ext)] }),
    });
    return (await response.json()).objects[0];
  }

  test('nothing falls back: a file that is not what its extension says is refused, with the way out', async () => {
    const refusals = [
      [BROKEN_MP3, 'mp3', 'CONTENT_DATA_INVALID'],
      [await animated('gif', 8, 8), 'gif', 'FILE_ORIGINAL_ANIMATED'],
      [PDF, 'pdf', 'FILE_FORMAT_UNKNOWN'],
      [Buffer.from('<p>'), 'html', 'FILE_FORMAT_UNKNOWN'],
    ];
    for (const [bytes, ext, code] of refusals) {
      const { status, error } = await put(bytes, ext);
      assert.deepEqual([status, error.code], [422, code], ext);
      assert.equal(WAY_OUT.exec(error.message)?.[1], ext);
    }
    assert.deepEqual(writesOf(store), []);
    assert.deepEqual(await put(BROKEN_MP3, 'fwdl'), { status: 'present', created: true });
  });

  test('a refusal that says nothing of the format names no way out', async () => {
    const other = await request(t, at(`${sha256Of(PDF)}.mp3`), { method: 'PUT', body: mp3Bytes(10) });
    const { error } = await other.json();
    assert.equal(error.code, 'UPLOAD_HASH_MISMATCH');
    assert.doesNotMatch(error.message, WAY_OUT);
    const [empty] = await batch([{ ...declaredOf(PDF, 'fwdl'), bytes: 0 }]);
    assert.deepEqual([empty.status, empty.code], ['refused', 'FILE_DECLARATION_INVALID']);
  });

  test('a file of any content has at most 5,000,000,000 bytes, whatever the site says', async () => {
    const sized = (bytes) => ({ sha256: 'a'.repeat(64), bytes, ext: 'fwdl' });
    const [largest] = await batch([sized(DOWNLOAD_MAX)]);
    assert.deepEqual([largest.status, largest.upload.parts], ['missing', Math.ceil(DOWNLOAD_MAX / MiB)]);
    const [over] = await batch([{ ...sized(DOWNLOAD_MAX + 1), sha256: 'b'.repeat(64) }]);
    assert.deepEqual([over.status, over.code], ['refused', 'CONTENT_DATA_TOO_LARGE']);
    assert.match(over.message, /5000000000 bytes/);
  });

  test('the limits of a known format are those of the site, else of the installation', async () => {
    const codeOf = async (bytes) => (await batch([{ sha256: 'a'.repeat(64), bytes, ext: 'mp3' }], 'check'))[0];
    assert.equal((await codeOf(20 * MiB)).status, 'missing');
    const refused = await codeOf(20 * MiB + 1);
    assert.equal(refused.code, 'CONTENT_DATA_TOO_LARGE');
    assert.match(refused.message, WAY_OUT);
    const ceilings = fileCeilingsOf({ limits: { audio: { maxBytes: MiB } } });
    t.use(store, null, t.scratch, { ceilings });
    assert.equal((await codeOf(MiB + 1)).code, 'CONTENT_DATA_TOO_LARGE');
    t.use(store, resolveDataSettings({ files: { limits: { audio: { maxBytes: 100 * MiB } } } }));
    assert.equal((await codeOf(100 * MiB)).status, 'missing');
  });

  test('a file of any content goes in parts, resumes, and is stored with a receipt of its own', async () => {
    const file = await localFile(t.scratch, 'film.bin', mp3Bytes(3.5 * MiB), 'fwdl');
    const stop = { onPart: (n) => n === 2 && Promise.reject(new Error('stopped')) };
    await assert.rejects(uploadFile(catalogClient(stop), file), /stopped/);
    assert.deepEqual(await uploadFile(catalogClient(), file), { status: 'present', sent: file.bytes - 2 * MiB });
    const { checked } = await receiptOf(store, file.sha256);
    assert.deepEqual(checked, [{ format: 'fwdl', checker: 1 }]);
    assert.equal(store.openUploads(), 0);
    assert.deepEqual(await uploadFile(catalogClient(), file), { status: 'present', sent: 0 });
  });

  test('a large picture goes in parts, never whole, to the private class and with its size in pixels', async () => {
    const bytes = await noisy(900, 700).png().toBuffer();
    assert.ok(bytes.length > MiB);
    assert.equal((await put(bytes, 'png')).error.code, 'UPLOAD_USE_PARTS');
    const file = await localFile(t.scratch, 'photo.png', bytes);
    await uploadFile(catalogClient(), file);
    assert.ok(store.keys().includes(`private/${file.sha256}.png`));
    assert.ok(!store.keys().some((key) => key.startsWith('media/')));
    assert.deepEqual(await factsOf(store, bytes, 'png'), { width: 900, height: 700, frames: 1 });
  });

  test('a broken picture that came in parts is refused at its completion, with the way out', async () => {
    const bytes = Buffer.concat([await noisy(900, 700).png().toBuffer(), Buffer.from('more')]);
    const file = await localFile(t.scratch, 'broken.png', bytes);
    await assert.rejects(uploadFile(catalogClient(), file), ({ code, message }) => {
      assert.match(message, WAY_OUT);
      return code === 'CONTENT_DATA_INVALID';
    });
    assert.ok(!store.keys().some((key) => key.startsWith('private/')));
  });

  test('an upload of one purpose is unknown to the other, and neither waits for the other', async () => {
    t.use(store, resolveDataSettings({ files: {} }));
    const bytes = mp3Bytes(2 * MiB);
    const [forCatalog] = await batch([declaredOf(bytes, 'mp3')]);
    const forSource = await askedToUpload(bytes);
    assert.deepEqual([forCatalog.status, forSource.status], ['missing', 'missing']);
    assert.notEqual(forCatalog.upload.href, forSource.upload.href);
    const id = forCatalog.upload.href.split('/').at(-1);
    assert.equal((await request(t, at(`uploads/${id}`))).status, 200);
    for (const [method, route] of [
      ['GET', id],
      ['POST', `${id}/complete`],
      ['DELETE', id],
    ]) {
      const refused = await request(t, `uploads/${route}`, { method });
      assert.deepEqual([refused.status, (await refused.json()).error.code], [404, 'UPLOAD_UNKNOWN'], method);
    }
  });

  async function askedToUpload(bytes) {
    const response = await request(t, 'batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'upload', objects: [declaredOf(bytes, 'mp3')] }),
    });
    return (await response.json()).objects[0];
  }

  test('an open upload goes on when the site stops taking data files, and one of a source ends', async () => {
    t.use(store, resolveDataSettings({ files: {} }));
    const file = await localFile(t.scratch, 'greeting.mp3', mp3Bytes(2.5 * MiB));
    const off = { onPart: (n) => n === 1 && t.use(store, null) };
    assert.equal((await uploadFile(catalogClient(off), file)).status, 'present');
    store = createMemoryStore();
    t.use(store, resolveDataSettings({ files: {} }));
    await assert.rejects(uploadFile(t.client(t.ownerKey, off), file), /FILES_NOT_ENABLED/);
  });

  test('the address has no download, and the right is that of the catalog', async () => {
    await put(PDF, 'fwdl');
    const read = await request(t, at(`${sha256Of(PDF)}.fwdl`));
    assert.deepEqual([read.status, (await read.json()).error.message], [405, 'Use PUT.']);
    assert.equal((await put(PDF, 'fwdl', { token: t.authorKey })).status, 'present', `${AUTHOR} may write media`);
    assert.equal((await put(PDF, 'fwdl', { token: 'nonsense' })).status, 401);
  });
});

describe('videos', { timeout: 120_000 }, () => {
  const LARGE_OVER = 2 * MiB;
  const ALLOWED = resolveDataSettings({ files: { allow: ['video'] } });
  let t;
  let store;
  before(async () => (t = await startUploadApi({ partBytes: MiB, largeOver: LARGE_OVER })));
  after(() => t?.close());
  beforeEach(() => {
    store = createMemoryStore();
    t.use(store, ALLOWED);
  });
  const client = () => t.client(t.ownerKey, { purpose: 'catalog', pollMs: 20, largeOver: LARGE_OVER });
  const filmOf = (bytes) => localFile(t.scratch, 'film.mp4', bytes);

  test('one goes in parts and is stored for browsers, with the receipt of its check', async () => {
    for (const bytes of [stretched(1.5 * MiB), stretched(2.5 * MiB)]) {
      const file = await filmOf(bytes);
      assert.deepEqual(await uploadFile(client(), file), { status: 'present', sent: bytes.length });
      assert.equal((await receiptOf(store, file.sha256)).checked[0].format, 'mp4');
      assert.ok(store.keys().includes(`media/${file.sha256}.mp4`));
    }
  });

  test('one that is cut off is refused by the check of the whole file, large or small, with the way out', async () => {
    for (const size of [1.5 * MiB, 2.5 * MiB]) {
      const file = await filmOf(stretched(size).subarray(0, -1));
      await assert.rejects(uploadFile(client(), file), ({ code, message }) => {
        assert.equal(code, 'CONTENT_DATA_INVALID');
        assert.match(message, /is cut off or damaged/);
        return true;
      });
      assert.equal(await receiptOf(store, file.sha256), null, 'nothing says that it was accepted');
    }
  });

  test('only a site that names the kind takes one: at the question, and at an upload that is open', async () => {
    const file = await filmOf(stretched(1.5 * MiB));
    const off = [null, resolveDataSettings({ files: {} }), resolveDataSettings({ files: { allow: ['text'] } })];
    for (const settings of off) {
      t.use(store, settings);
      await assert.rejects(uploadFile(client(), file), ({ code, message }) => {
        assert.equal(code, 'FILE_KIND_NOT_ALLOWED');
        assert.match(message, WAY_OUT);
        return true;
      });
      assert.deepEqual(writesOf(store), []);
    }
    t.use(store, ALLOWED);
    const stopped = { ...client(), onPart: (n) => n === 1 && t.use(store, null) };
    await assert.rejects(uploadFile(stopped, file), { code: 'FILE_KIND_NOT_ALLOWED' });
  });

  test('the limit is that of the site: 100 MB, more where it says so, and never over that of the installation', async () => {
    const asked = async (bytes) => {
      const url = `${t.api.base}/api/sites/acme/media/files/batch`;
      const object = { sha256: sha256Of(smallVideo()), bytes, ext: 'mp4' };
      const body = JSON.stringify({ operation: 'check', objects: [object] });
      const headers = { 'content-type': 'application/json' };
      return (await (await request(t, url, { method: 'POST', headers, body })).json()).objects[0];
    };
    assert.equal((await asked(100 * MiB)).status, 'missing');
    assert.equal((await asked(100 * MiB + 1)).code, 'CONTENT_DATA_TOO_LARGE');
    t.use(store, resolveDataSettings({ files: { allow: ['video'], limits: { video: { maxBytes: 2048 * MiB } } } }));
    assert.equal((await asked(2048 * MiB)).status, 'missing');
    assert.equal((await asked(2048 * MiB + 1)).code, 'CONTENT_DATA_TOO_LARGE');
  });
});

describe('a large file whose receipt is lost', { timeout: 120_000 }, () => {
  test('is hashed apart from the request, and present only then', async () => {
    const t = await startUploadApi({ partBytes: MiB, largeOver: MiB });
    try {
      const bytes = mp3Bytes(2.5 * MiB);
      const file = await localFile(t.scratch, 'film.bin', bytes, 'fwdl');
      const client = t.client(t.ownerKey, { purpose: 'catalog', pollMs: 20 });
      const lost = createMemoryStore();
      await lost.putCreateOnly(`media/${file.sha256}.fwdl`, bytes);
      t.use(lost, null);
      const at = `${t.api.base}/api/sites/acme/media/files/batch`;
      const { path: _path, ...declared } = file;
      const body = JSON.stringify({ operation: 'check', objects: [declared] });
      const headers = { 'content-type': 'application/json' };
      const [answer] = (await (await request(t, at, { method: 'POST', headers, body })).json()).objects;
      assert.equal(answer.status, 'unverified', 'a question does not read it');
      assert.deepEqual(await uploadFile(client, file), { status: 'present', sent: 0 });
      assert.equal((await receiptOf(lost, file.sha256)).checked[0].format, 'fwdl');
    } finally {
      await t.close();
    }
  });
});
