// The storage format of files that are only downloaded (docs/contracts/media-catalog.md §8.1) is no data file format:
// no page links one as a data file or through a pointer, no setting allows it, and every way to upload refuses it.
// Its headers come from one function, whose policy no responder can loosen or repeat.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { DATA_FILE_FORMATS, dataFileHeaders } from '@foliwake/release-formats/data-files';
import { DOWNLOAD_ONLY_EXTENSION, downloadOnlyHeaders, isDownloadOnly } from '@foliwake/release-formats/download-only';

import { OriginalUnavailable, readOriginal } from '../../dist/catalog/index.js';
import { originalBytes } from '../../dist/core/media/original.js';
import { pushedPath } from '../../dist/core/sources/push-schema.js';
import {
  FILE_KINDS,
  checkedFormatOf,
  dataSettingsOfExtensions,
  kindFor,
  kindForAny,
  originalKindFor,
} from '../../dist/files/kinds.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { NEVER_KIND_EXTENSIONS, registryProblems } from '../../dist/files/registry-rules.js';
import { fileSettingProblems, resolveDataSettings } from '../../dist/sites/file-settings.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { buildPage, pageText } from '../content/data-helpers.js';
import { PUBLISHED, watchedDownloads } from '../helpers/download-site.js';
import { batch, request, sha256Of, startUploadApi, writesOf } from './upload-helpers.js';

const { bytes, hash, key } = PUBLISHED.html;
const TAKES_ALL = { allow: ['.csv', '.fwdl', '.fwix'], maxReleaseBytes: 1e9 };

test('the policy: five headers, whatever a responder says of its own', () => {
  const policy = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': 'attachment',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  assert.deepEqual(downloadOnlyHeaders(), policy);
  const own = {
    'Cache-Control': 'no-store',
    'content-type': 'text/html',
    'content-disposition': 'inline; filename="a.html"',
    'content-security-policy': "default-src 'self'",
    'CROSS-ORIGIN-RESOURCE-POLICY': 'cross-origin',
  };
  assert.deepEqual(downloadOnlyHeaders(own), { 'Cache-Control': 'no-store', ...policy });
});

test('a file name only of the alphabet the engine makes names of', () => {
  const { 'Content-Disposition': named, ...rest } = downloadOnlyHeaders(
    { 'content-disposition': 'inline' },
    'a_b-v2.pdf',
  );
  assert.equal(named, 'attachment; filename="a_b-v2.pdf"');
  assert.deepEqual({ 'Content-Disposition': 'attachment', ...rest }, downloadOnlyHeaders());
  for (const name of [
    '',
    'a',
    'a"b.pdf',
    'a/b.pdf',
    '../b.pdf',
    '.pdf',
    'A.pdf',
    'a.pdf\r\nX: y',
    'a.b.pdf',
    'é.pdf',
  ]) {
    assert.throws(() => downloadOnlyHeaders({}, name), TypeError, name);
  }
});

test('which names are such a file: by the extension, in any spelling', () => {
  for (const name of ['.fwdl', key, `preview/${key}`, `media/${hash}.FWDL`]) assert.ok(isDownloadOnly(name), name);
  for (const name of ['.mp3', '.fwix', 'fwdl', `${key}.mp3`, `${key}.ptr`]) assert.ok(!isDownloadOnly(name), name);
});

test('no kind has it, no setting allows it, and a registry that had it would not load', () => {
  assert.equal(DATA_FILE_FORMATS[DOWNLOAD_ONLY_EXTENSION], undefined);
  assert.deepEqual(dataFileHeaders(DOWNLOAD_ONLY_EXTENSION), {});
  assert.ok(NEVER_KIND_EXTENSIONS.includes(DOWNLOAD_ONLY_EXTENSION));
  assert.equal(kindForAny('.fwdl'), null);
  assert.equal(kindFor('.fwdl', TAKES_ALL), null);
  assert.equal(originalKindFor('.fwdl'), null);
  assert.equal(checkedFormatOf('.fwdl'), null);
  assert.deepEqual(dataSettingsOfExtensions(['.fwdl']).allow, []);
  for (const name of ['fwdl', '.fwdl', 'file']) {
    assert.equal(fileSettingProblems({ files: { allow: [name] } }).length, 1, name);
  }
  const audio = FILE_KINDS.find((kind) => kind.id === 'audio');
  const broken = { ...audio, id: 'file', formats: [{ ...audio.formats[0], ext: '.fwdl' }] };
  assert.match(registryProblems([broken]).join('\n'), /\.fwdl can never be a kind/);
});

test('a link to one is no data link, alone, beside a pointer or by a pointer', async () => {
  const pointer = pointerBytes({ sha256: hash, bytes: bytes.length, type: 'application/octet-stream' });
  const page = pageText('[Manual](./files/manual.fwdl)');
  const sources = [
    { 'files/manual.fwdl': bytes },
    { 'files/manual.fwdl.ptr': pointer },
    { 'files/manual.fwdl': bytes, 'files/manual.fwdl.ptr': pointer },
  ];
  for (const files of sources) {
    for (const data of [TAKES_ALL, resolveDataSettings({ files: { allow: ['text', 'indexed'] } })]) {
      const built = await buildPage({ 'p.md': page, ...files }, { data });
      const what = Object.keys(files).join(' and ');
      assert.equal(built.data, undefined, `${what}: no data file of the page`);
      assert.doesNotMatch(String(built.body), /\/media\//, `${what}: the link stays as it is written`);
    }
  }
});

test('a push of a project folder takes none', () => {
  for (const name of ['files/manual.fwdl', 'files/manual.FWDL'])
    assert.equal(pushedPath.safeParse(name).success, false);
});

describe('uploads', { timeout: 120_000 }, () => {
  let api;
  let store;
  before(async () => {
    api = await startUploadApi();
  });
  after(() => api?.close());
  beforeEach(() => {
    store = createMemoryStore();
  });

  const SITES = { 'a site that takes data files': TAKES_ALL, 'a site without them': null };
  const REFUSALS = ['FILE_KIND_NOT_ALLOWED', 'FILES_NOT_ENABLED'];

  for (const [name, settings] of Object.entries(SITES)) {
    test(`${name}: refused by the batch check, for one part and for many, and by the whole-file PUT`, async () => {
      api.use(store, settings);
      const objects = ['fwdl', '.FWDL'].flatMap((ext) => [
        { sha256: hash, bytes: bytes.length, ext },
        { sha256: hash, bytes: 40 * 1024 * 1024, ext },
      ]);
      for (const operation of ['upload', 'check']) {
        const { body } = await batch(api, objects, api.ownerKey, operation);
        assert.deepEqual(new Set(body.objects.map(({ status }) => status)), new Set(['refused']), operation);
        for (const { code } of body.objects) assert.ok(REFUSALS.includes(code), code);
      }
      const put = await request(api, `${sha256Of(bytes)}.fwdl`, { method: 'PUT', body: bytes });
      assert.equal(put.status, 422);
      assert.ok(REFUSALS.includes((await put.json()).error.code));
      assert.deepEqual(writesOf(store), []);
    });
  }
});

describe('the signed-in download', { timeout: 120_000 }, () => {
  let api;
  before(async () => {
    api = await startUploadApi();
  });
  after(() => api?.close());

  test('needs a key, and answers 404 for a file that is not stored', async () => {
    api.use(createMemoryStore(), null);
    assert.equal((await request(api, `${hash}.fwdl`, { token: 'nonsense' })).status, 401);
    const missing = await request(api, `${hash}.fwdl`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, 'FILE_NOT_STORED');
  });

  test('from a store that cannot stream is refused before anything is read', async () => {
    const memory = createMemoryStore();
    await memory.putCreateOnly(key, bytes);
    const { reads, store } = watchedDownloads(memory);
    api.use({ ...store, getStream: undefined }, TAKES_ALL);
    const response = await request(api, `${hash}.fwdl`);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'FILE_NOT_STREAMED');
    assert.deepEqual(reads, []);
  });
});

describe('a version of the catalog that is such a file', () => {
  const version = { n: 1, sha256: hash, ext: 'fwdl', bytes: bytes.length, class: 'media', original: 'html' };

  test('is not read whole as an original: refused before the store is asked', async () => {
    const memory = createMemoryStore();
    await memory.putCreateOnly(key, bytes);
    const { reads, store } = watchedDownloads(memory);
    await assert.rejects(readOriginal(store, version), (error) => {
      assert.ok(error instanceof OriginalUnavailable);
      return error.why === 'download';
    });
    await assert.rejects(originalBytes(store, version), (error) => {
      assert.equal(error.coreError.code, 'MEDIA_KIND_UNSUPPORTED');
      return error.coreError.category === 'refused';
    });
    assert.deepEqual(reads, []);
  });
});
