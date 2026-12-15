// MP3 narration (src/files/audio.ts, src/content/narration.ts): an audio link like a data link, at most 20 MB, and a
// warning when the sidecar `<name>.mp3.source.json` records the hash of an older chapter text.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { audioKind } from '../../dist/files/audio.js';
import { bytesReader } from '../../dist/files/byte-reader.js';
import { extensionsOf, fileContentType } from '../../dist/files/kinds.js';
import { buildPage, dataLinkTag, errors, pageText, warnings } from '../content/data-helpers.js';

const MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const sidecar = (hash) => ({ schema: 'narration-source/1', sha256: hash });

const CHAPTERS = [
  '## Neman, 24 June',
  '',
  'The army crosses the river. [Listen](./audio/neman.mp3)',
  '',
  '---',
  '',
  '## Moscow',
  '',
  'The city burns.',
].join('\n');
const NEMAN_TEXT = 'P Neman, 24 June The army crosses the river. Listen';

test('the audio kind: .mp3, 20 MB, audio/mpeg, an MP3 signature', () => {
  assert.deepEqual(extensionsOf(audioKind), ['.mp3']);
  assert.equal(audioKind.maxBytes, 20 * 1024 * 1024);
  assert.equal(audioKind.ceilingBytes, 200 * 1024 * 1024);
  assert.equal(fileContentType('.mp3'), 'audio/mpeg');
  const [mp3] = audioKind.formats;
  assert.equal(mp3.validate, 'head');
  const check = (bytes) => mp3.check(bytesReader(bytes), '"a.mp3"');
  assert.deepEqual(check(MP3), { ok: true });
  assert.deepEqual(check(new Uint8Array([0xff, 0xfb, 0x90, 0])), { ok: true });
  const wav = check(new TextEncoder().encode('RIFF....WAVE'));
  assert.equal(wav.message, '"a.mp3" is not an MP3 file.');
});

test('an audio link renders like a data link; without a sidecar there is nothing to warn about', async () => {
  const p = await buildPage({ 'p.md': pageText('[Listen](./audio/neman.mp3)'), 'audio/neman.mp3': MP3 });
  assert.deepEqual(p.diagnostics, []);
  const link = dataLinkTag({ href: '/media/audio/neman.mp3', type: 'audio/mpeg', kind: 'audio', name: 'neman.mp3' });
  assert.ok(p.body.includes(`${link}Listen</a>`), p.body);
  assert.equal(p.data['audio/neman.mp3'].kind, 'audio');
});

test('narration sidecar: the current chapter hash passes; an older hash warns and says what to do', async () => {
  const files = { 'p.md': pageText(CHAPTERS, { authoring: 'blocks-v3' }), 'audio/neman.mp3': MP3 };
  const current = await buildPage({ ...files, 'audio/neman.mp3.source.json': sidecar(sha256(NEMAN_TEXT)) });
  assert.deepEqual(current.diagnostics, [], 'the chapter text is the section holding the link, not the whole page');
  const stale = await buildPage({ ...files, 'audio/neman.mp3.source.json': sidecar(sha256('an older text')) });
  assert.deepEqual(errors(stale), [], 'a stale narration is a warning, the page still renders');
  assert.ok(stale.body);
  const [warning] = warnings(stale);
  assert.equal(warning.code, 'CONTENT_DATA_NARRATION_STALE');
  assert.equal(warning.message, 'The narration "neman.mp3" was made from an older text of chapter "Neman, 24 June".');
  assert.equal(
    warning.fix,
    'Regenerate the narration for chapter "Neman, 24 June", then write ' +
      `{"schema": "narration-source/1", "sha256": "${sha256(NEMAN_TEXT)}"} into "neman.mp3.source.json".`,
  );
});

test('a broken sidecar is a warning too; an MP3 over 20 MB and a non-MP3 are errors', async () => {
  const broken = await buildPage({
    'p.md': pageText('[Listen](./audio/neman.mp3)'),
    'audio/neman.mp3': MP3,
    'audio/neman.mp3.source.json': '{"sha256": 1}',
  });
  assert.equal(warnings(broken)[0].message, '"neman.mp3.source.json" is not a narration source record.');
  const big = new Uint8Array(20 * 1024 * 1024 + 1);
  big.set(MP3);
  const large = await buildPage({ 'p.md': pageText('[Listen](./audio/neman.mp3)'), 'audio/neman.mp3': big });
  assert.equal(errors(large)[0].code, 'CONTENT_DATA_TOO_LARGE');
  assert.match(errors(large)[0].message, /is 20\.0 MB \(20971521 bytes\), over the limit: /);
  assert.match(errors(large)[0].message, /this site's audio limit is 20 MB \(20971520 bytes\)/);
  const wav = await buildPage({ 'p.md': pageText('[Listen](./audio/neman.mp3)'), 'audio/neman.mp3': 'RIFF' });
  assert.equal(errors(wav)[0].code, 'CONTENT_DATA_INVALID');
});

test('a sidecar over 4 KB is refused like in a sync: CONTENT_DATA_TOO_LARGE, an error', async () => {
  const oversized = await buildPage({
    'p.md': pageText('[Listen](./audio/neman.mp3)'),
    'audio/neman.mp3': MP3,
    'audio/neman.mp3.source.json': JSON.stringify({ ...sidecar('0'.repeat(64)), note: 'x'.repeat(4096) }),
  });
  const [error] = errors(oversized);
  assert.equal(error.code, 'CONTENT_DATA_TOO_LARGE');
  const limit = 'a narration source record can be at most 4 KB';
  assert.match(error.message, new RegExp(`^"neman\\.mp3\\.source\\.json" is \\d+ bytes; ${limit}\\.$`));
  assert.deepEqual(warnings(oversized), []);
});
