// File-layer slice 4d acceptance: an 87 MB MP3 behind a pointer publishes on a site whose only changed setting is
// `files.limits.audio`, and the same file inline is refused by `maxReleaseBytes` (50 MB by default): pointer-backed
// files do not count against it (file-layer §3). The engine sets `pointer: true` from its own resolution: a pointer
// file that tries to say so itself is refused, an inline file never gets it, and a pointer whose blob the store does
// not hold is CONTENT_POINTER_BLOB_MISSING. Publishing by pointer sends none of the file's bytes.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { pointerBytes } from '../../dist/files/pointer.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { cleanupAll, live, setup } from './helpers.js';

after(cleanupAll);

const MB = 1024 * 1024;
const PAGE = '---\nid: talk\npath: /talk\ntitle: Talk\n---\n\n# Talk\n\n[Listen](./audio/talk.mp3)\n';
/** The site's only change from the defaults: audio files up to 100 MB (the release limit stays 50 MB). */
const DATA = resolveDataSettings({ files: { limits: { audio: { maxBytes: 100 * MB } } } });

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function mp3Of(size) {
  const bytes = randomBytes(size);
  bytes.write('ID3', 0, 'latin1');
  return bytes;
}

async function writeContent(ws, file, bytes) {
  const target = path.join(ws, 'content', ...file.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

async function talkSite() {
  const site = await setup({ data: DATA });
  await writeContent(site.ws, 'talk.md', PAGE);
  return site;
}

const errorCodes = (result) => (result.diagnostics ?? []).map((diagnostic) => diagnostic.code);

test(
  'an 87 MB MP3 inline is refused by maxReleaseBytes; behind a pointer it publishes',
  { timeout: 120_000 },
  async () => {
    assert.equal(DATA.maxReleaseBytes, 50 * MB, 'the release limit is the default');
    const { ws, store, publisher } = await talkSite();
    const audio = mp3Of(87 * MB);
    const blob = { sha256: sha(audio), bytes: audio.length, type: 'audio/mpeg' };
    const key = `media/${blob.sha256}.mp3`;

    await writeContent(ws, 'audio/talk.mp3', audio);
    const inline = await publisher.publish({ pages: ['talk'], requestedBy: 'test' });
    assert.equal(inline.state, 'failed', JSON.stringify(inline).slice(0, 400));
    assert.equal(inline.code, 'PUBLISH_DATA_LIMIT');
    assert.match(inline.message, /asset add/);
    assert.equal((await store.head(key)).status, 'missing', 'nothing of the refused release was stored');

    // The blob arrives by its own upload (simulated: written create-only, no receipt yet); the folder gets a pointer.
    assert.equal((await store.putCreateOnly(key, audio, 'audio/mpeg')).status, 'created');
    await rm(path.join(ws, 'content', 'audio', 'talk.mp3'));
    await writeContent(ws, 'audio/talk.mp3.ptr', pointerBytes(blob));
    const writesBefore = store.log.length;
    const published = await publisher.publish({ pages: ['talk'], requestedBy: 'test' });
    assert.equal(published.state, 'committed', JSON.stringify(published).slice(0, 600));
    const entry = (await live(store)).cr.entries['/talk'];
    const record = {
      sha256: blob.sha256,
      ext: 'mp3',
      kind: 'audio',
      type: 'audio/mpeg',
      bytes: 87 * MB,
      pointer: true,
    };
    assert.deepEqual(entry.metadata.files, { 'audio/talk.mp3': record });
    assert.ok(entry.media.includes(key), 'the entry lists the blob key, so the origin may serve it');
    const reads = new Set(['get', 'head', 'getStream']);
    const writes = store.log.slice(writesBefore).filter(([op, written]) => !reads.has(op) && written === key);
    assert.deepEqual(writes, [], 'publishing by pointer wrote nothing to the blob key');
    assert.equal((await store.head(`file-facts/v1/${blob.sha256}.json`)).status, 'ok', 'checked once, receipt written');
  },
);

test('a pointer whose blob the store does not hold is CONTENT_POINTER_BLOB_MISSING', async () => {
  const { ws, publisher } = await talkSite();
  const pointer = { sha256: 'a'.repeat(64), bytes: 5 * MB, type: 'audio/mpeg' };
  await writeContent(ws, 'audio/talk.mp3.ptr', pointerBytes(pointer));
  const result = await publisher.publish({ pages: ['talk'], requestedBy: 'test' });
  assert.equal(result.state, 'failed');
  assert.ok(errorCodes(result).includes('CONTENT_POINTER_BLOB_MISSING'), JSON.stringify(result).slice(0, 600));
});

test('a client cannot set pointer: true: a pointer saying so is refused, an inline record never has it', async () => {
  const { ws, store, publisher } = await talkSite();
  const audio = mp3Of(4096);
  const blob = { sha256: sha(audio), bytes: audio.length, type: 'audio/mpeg' };
  await store.putCreateOnly(`media/${blob.sha256}.mp3`, audio, 'audio/mpeg');
  const claimed = `${JSON.stringify({ schema: 'foliwake-pointer/1', ...blob, pointer: true })}\n`;
  await writeContent(ws, 'audio/talk.mp3.ptr', claimed);
  const refused = await publisher.publish({ pages: ['talk'], requestedBy: 'test' });
  assert.equal(refused.state, 'failed');
  assert.ok(errorCodes(refused).includes('CONTENT_POINTER_INVALID'), JSON.stringify(refused).slice(0, 600));

  await rm(path.join(ws, 'content', 'audio', 'talk.mp3.ptr'));
  await writeContent(ws, 'audio/talk.mp3', audio);
  const inline = await publisher.publish({ pages: ['talk'], requestedBy: 'test' });
  assert.equal(inline.state, 'committed', JSON.stringify(inline).slice(0, 600));
  const record = (await live(store)).cr.entries['/talk'].metadata.files['audio/talk.mp3'];
  assert.equal(record.pointer, undefined, 'an inline file is never recorded as pointer-backed');
});

test('a stored blob of another size than its pointer is CONTENT_POINTER_INVALID', async () => {
  const { ws, store, publisher } = await talkSite();
  const audio = mp3Of(4096);
  const blob = { sha256: sha(audio), bytes: audio.length + 1, type: 'audio/mpeg' };
  await store.putCreateOnly(`media/${blob.sha256}.mp3`, audio, 'audio/mpeg');
  await writeContent(ws, 'audio/talk.mp3.ptr', pointerBytes(blob));
  const result = await publisher.publish({ pages: ['talk'], requestedBy: 'test' });
  assert.equal(result.state, 'failed');
  assert.ok(errorCodes(result).includes('CONTENT_POINTER_INVALID'), JSON.stringify(result).slice(0, 600));
});
