import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { codeFileKey } from '../../dist/publish/records.js';
import { asRole, coreErrorOf } from './helpers.js';
import { editorFileSite } from './editor-file-site.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const LIMIT = 2 * 1024 * 1024;

describe('authors.editorFile', () => {
  let f;
  let author;
  before(async () => {
    f = await editorFileSite();
    author = createCaller(f.runtime, { grant: asRole('acme', 'author', { sites: ['acme'] }) });
  });
  after(async () => f?.close());

  const read = (path, site = 'acme') => author.authors.editorFile({ site, path });

  test('no live code is not_found, even when preview has code', async () => {
    const release = await f.release({ 'editor/palette.json': Buffer.from('{}') });
    await f.select(release, 'preview');
    const failure = await coreErrorOf(read('palette.json'));
    assert.equal(failure.coreError.code, 'EDITOR_NO_LIVE_CODE');
    assert.equal(failure.coreError.category, 'not_found');
  });

  test('an author reads exact binary bytes, media type, relative path and live release', async () => {
    const release = await f.release({ 'editor/labels/en/1.2.png': PNG });
    await f.select(release);
    assert.deepEqual(await read('labels/en/1.2.png'), {
      release,
      path: 'labels/en/1.2.png',
      mediaType: 'image/png',
      bytes: PNG.toString('base64'),
    });
    assert.deepEqual(Buffer.from((await read('labels/en/1.2.png')).bytes, 'base64'), PNG);
  });

  test('current live wins over prepared and preview releases, and follows promotion and rollback', async () => {
    const first = await f.release({ 'editor/palette.json': Buffer.from('{"version":1}') });
    const second = await f.release({ 'editor/palette.json': Buffer.from('{"version":2}') });
    await f.select(first);
    await f.select(second, 'preview');
    assert.equal((await read('palette.json')).release, first);
    await f.select(second);
    const changed = await read('palette.json');
    assert.equal(changed.release, second);
    assert.equal(changed.mediaType, 'application/json');
    assert.equal(Buffer.from(changed.bytes, 'base64').toString(), '{"version":2}');
    await f.select(first);
    assert.equal((await read('palette.json')).release, first);
  });

  test('missing or unlisted file is not_found, including an object outside the manifest', async () => {
    const release = await f.release({ 'editor/kept.json': Buffer.from('{}') });
    await f.select(release);
    await f.put(codeFileKey(release, 'editor/unlisted.json'), Buffer.from('{}'));
    for (const name of ['missing.json', 'unlisted.json']) {
      const failure = await coreErrorOf(read(name));
      assert.equal(failure.coreError.code, 'EDITOR_FILE_MISSING');
      assert.equal(failure.coreError.category, 'not_found');
    }
    const other = await f.release({ 'editor/kept.json': Buffer.from('{"other":true}') });
    const manifest = await f.store.get(`code-releases/${other}.json`);
    assert.equal(manifest.status, 'ok');
    // Copy the valid manifest alone into a fresh site store: its declared object is missing.
    const empty = await editorFileSite();
    try {
      await empty.put(`code-releases/${other}.json`, manifest.body);
      await empty.select(other);
      const core = createCaller(empty.runtime, { grant: asRole('acme', 'author') });
      const failure = await coreErrorOf(core.authors.editorFile({ site: 'acme', path: 'kept.json' }));
      assert.equal(failure.coreError.category, 'not_found');
    } finally {
      await empty.close();
    }
  });

  test('2 MiB is accepted; one byte above it is refused', async () => {
    const release = await f.release({
      'editor/limit.png': Buffer.alloc(LIMIT, 0x80),
      'editor/large.png': Buffer.alloc(LIMIT + 1, 0x80),
    });
    await f.select(release);
    assert.equal(Buffer.from((await read('limit.png')).bytes, 'base64').length, LIMIT);
    const failure = await coreErrorOf(read('large.png'));
    assert.equal(failure.coreError.code, 'EDITOR_FILE_TOO_LARGE');
    assert.equal(failure.coreError.category, 'refused');
  });

  test('a damaged file cannot be returned under a valid release id', async () => {
    const release = await f.release({ 'editor/data.json': Buffer.from('{"ok":true}') });
    await f.select(release);
    await f.put(codeFileKey(release, 'editor/data.json'), Buffer.from('{"ok":false}'));
    assert.equal((await coreErrorOf(read('data.json'))).coreError.code, 'EDITOR_FILE_INVALID');
  });

  test('unsafe paths and unsupported extensions fail before site settings or storage', async () => {
    const count = f.settingsReads();
    for (const path of [
      '',
      '/palette.json',
      '../palette.json',
      'a/../palette.json',
      'a..b.json',
      'a\\b.png',
      'a//b.png',
      './a.png',
      'a/.hidden.png',
      '%2e%2e/a.png',
      'a%2fb.png',
      'a.png?x=1',
      'a.png#x',
      'a\0.png',
      'palette.yaml',
      'page.html',
      'image.PNG',
      'a/'.repeat(512) + 'a.png',
    ]) {
      assert.equal((await coreErrorOf(read(path))).coreError.code, 'INVALID_INPUT', path);
    }
    assert.equal(f.settingsReads(), count);
  });

  test('viewer, missing grant and another site are refused before storage is opened', async () => {
    const count = f.settingsReads();
    for (const [grant, code] of [
      [asRole('acme', 'viewer'), 'ROLE_FORBIDS'],
      [asRole('acme', 'ci'), 'ROLE_FORBIDS'],
      [asRole('elsewhere', 'author'), 'FORBIDDEN'],
      [null, 'UNAUTHORIZED'],
    ]) {
      const core = createCaller(f.runtime, { grant });
      const failure = await coreErrorOf(core.authors.editorFile({ site: 'acme', path: 'palette.json' }));
      assert.equal(failure.coreError.code, code);
    }
    assert.equal((await coreErrorOf(read('palette.json', 'other'))).coreError.code, 'FORBIDDEN');
    assert.equal(f.settingsReads(), count);
  });
});
