// The `video` kind (src/files/video.ts, src/files/mp4-boxes.ts): what is taken as an MP4 file with a video track, and
// what of a hostile one is refused, with few and small reads whatever its boxes say.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { bytesReader } from '../../dist/files/byte-reader.js';
import { memorySource } from '../../dist/files/byte-source.js';
import { checkFormat, isLargeStream } from '../../dist/files/check-format.js';
import { extensionsOf, fileContentType, playedTypeOf } from '../../dist/files/kinds.js';
import { MAX_BOXES } from '../../dist/files/mp4-boxes.js';
import { videoKind } from '../../dist/files/video.js';
import { MOVING_SQUARE, box, ftyp, longBox, moov, smallVideo, stretched, track } from '../helpers/video.js';

const [mp4] = videoKind.formats;
const MiB = 1024 * 1024;

const headOf = (bytes) => mp4.check(bytesReader(bytes.subarray(0, mp4.headBytes), bytes.length), 'The file');
/** Both checks, as every way in runs them, here without a thread. */
async function checked(bytes, source = memorySource(bytes)) {
  const head = headOf(bytes);
  return head.ok ? mp4.checkWhole(source, 'The file') : head;
}
const joined = (...boxes) => Buffer.concat(boxes);

test('the kind: .mp4, video/mp4, 100 MB, at most 2 GB, only where a site names it, never held whole', () => {
  assert.deepEqual(extensionsOf(videoKind), ['.mp4']);
  assert.deepEqual([videoKind.maxBytes, videoKind.ceilingBytes], [100 * MiB, 2048 * MiB]);
  assert.deepEqual([videoKind.availability, videoKind.isAskedOfCatalog, videoKind.keyClass], ['allow', true, 'media']);
  const { range, rangesOnlyAbove, disposition, streamedOnly } = videoKind.delivery;
  assert.deepEqual([range, rangesOnlyAbove, disposition, streamedOnly], [true, null, 'inline', true]);
  assert.deepEqual([fileContentType('.mp4'), playedTypeOf('.mp4')], ['video/mp4', 'video/mp4']);
  assert.equal(isLargeStream(mp4, 64 * MiB + 1), true, 'a larger one is checked after its upload');
});

const TAKEN = {
  'a real file with its index at the end': MOVING_SQUARE,
  'the same with much between': stretched(200_000),
  'its index first': joined(ftyp(), moov(track()), box('mdat', ['pictures'])),
  'sound beside the pictures': joined(ftyp(), moov(track('soun'), track('vide')), box('mdat')),
  'a length in 64 bits': joined(ftyp(), longBox('mdat', ['pictures']), moov(track())),
  'a last box without a length': joined(ftyp(), moov(track()), box('mdat', ['pictures'], { size: 0 })),
  'a brand of the family among others': joined(ftyp('XAVC', ['mp42']), moov(track())),
  'fragments, and boxes nobody knows': joined(ftyp('iso5', []), box('uuid'), moov(track()), box('moof'), box('mdat')),
};
for (const [what, bytes] of Object.entries(TAKEN)) {
  test(`taken: ${what}`, async () => assert.deepEqual(await checked(bytes), { ok: true }));
}

const HUGE = 2 ** 32 - 1;
const REFUSED = {
  'nothing of a file': [Buffer.from('a film'), /is not an MP4 file/],
  zeros: [Buffer.alloc(4096), /is not an MP4 file/],
  'a page': [Buffer.from('<!doctype html><script>1</script>'), /is not an MP4 file/],
  'boxes without a file type': [moov(track()), /is not an MP4 file/],
  'a file type longer than the file': [box('ftyp', ['isom'], { size: HUGE }), /is not an MP4 file/],
  'a file type of thousands of brands': [joined(ftyp('isom', Array(2000).fill('iso2')), moov(track())), /too long/],
  'a file type cut inside a brand': [joined(box('ftyp', ['isom', Buffer.alloc(4), 'is']), moov(track())), /another/],
  QuickTime: [joined(ftyp('qt  ', ['qt  ']), moov(track())), /another format/],
  'a picture (AVIF)': [joined(ftyp('avif', ['mif1', 'miaf']), box('meta')), /another format/],
  'no index': [joined(ftyp(), box('mdat', ['pictures'])), /has no index \(moov\)/],
  'two of them': [joined(ftyp(), moov(track()), moov(track())), /more than one index/],
  'an index deeper in another box': [joined(ftyp(), box('free', [moov(track())])), /has no index/],
  'sound alone': [joined(ftyp('M4A ', ['mp42', 'isom']), moov(track('soun'))), /has no video track/],
  'an index without tracks': [joined(ftyp(), moov()), /has no video track/],
  'the word in a place that is none of a track': [joined(ftyp(), moov(box('udta', [track()]))), /has no video track/],
  'a track that does not say what it holds': [
    joined(ftyp(), moov(box('trak', [box('mdia', [box('hdlr', ['vide'])])]))),
    /does not say what it holds/,
  ],
  'the end of the file missing': [MOVING_SQUARE.subarray(0, -1), /cut off or damaged/],
  'half of the pictures': [joined(ftyp(), moov(track()), box('mdat', ['pic'], { size: 5000 })), /cut off/],
  'a length under the header': [joined(ftyp(), box('mdat', [], { size: 7 }), moov(track())), /cut off or damaged/],
  'a length of 64 bits under its header': [joined(ftyp(), longBox('mdat', [], { size: 15 })), /cut off or damaged/],
  'one past every number': [joined(ftyp(), longBox('mdat', [], { size: 2n ** 64n - 1n })), /cut off or damaged/],
  'one that is not all there': [joined(ftyp(), box('mdat', ['abc'], { size: 1 })), /cut off or damaged/],
  'bytes left over': [joined(smallVideo(), Buffer.from('end')), /cut off or damaged/],
  'an inner box longer than the one around it': [
    joined(ftyp(), box('moov', [box('trak', [], { size: 4000 })]), box('free', [Buffer.alloc(8000)])),
    /cut off or damaged/,
  ],
  'an inner box without a length': [
    joined(ftyp(), box('moov', [track(), box('trak', [], { size: 0 })])),
    /a box inside another one has no size/,
  ],
};
for (const [what, [bytes, reason]] of Object.entries(REFUSED)) {
  test(`refused: ${what}`, async () => {
    const { ok, code, message, fix } = await checked(bytes);
    assert.deepEqual([ok, code], [false, 'CONTENT_DATA_INVALID']);
    assert.match(message, reason);
    assert.match(message, /^The file .*\.$/);
    assert.match(fix, /Export the video as MP4 again/);
  });
}

describe('the reads', () => {
  /** A source that notes what is read of it. */
  function watched(source) {
    const reads = [];
    const readInto = (offset, target) => {
      reads.push(target.byteLength);
      return source.readInto(offset, target);
    };
    return { reads, source: { size: source.size, readInto } };
  }

  test('are headers only, however long the boxes are', async () => {
    const { reads, source } = watched(memorySource(stretched(5 * MiB)));
    assert.deepEqual(await mp4.checkWhole(source, 'The file'), { ok: true });
    assert.ok(Math.max(...reads) <= 16, String(reads));
    assert.ok(reads.length < 100, String(reads.length));
  });

  for (const [where, around] of [
    ['in the file', (many) => joined(ftyp(), many, moov(track()))],
    ['in its index', (many) => joined(ftyp(), box('moov', [many, track()]))],
  ]) {
    test(`end when there are too many boxes ${where}`, async () => {
      const bytes = around(Buffer.concat(Array(MAX_BOXES + 10).fill(box('free'))));
      const { reads, source } = watched(memorySource(bytes));
      assert.match((await mp4.checkWhole(source, 'The file')).message, /has more than 100000 boxes/);
      assert.ok(reads.length <= MAX_BOXES, String(reads.length));
    });
  }

  test('that fail are no fault of the file', async () => {
    const source = { size: 5000, readInto: async () => assert.fail('the storage is away') };
    await assert.rejects(mp4.checkWhole(source, 'The file'), /the storage is away/);
  });
});

test('a path that has the first bytes only cannot take a video', async () => {
  const file = { format: mp4, label: 'The file' };
  await assert.rejects(checkFormat(file, bytesReader(MOVING_SQUARE), null), /the whole file must be checked/);
});

test('the check runs on a thread of the pool, as every way in runs it', { timeout: 30_000 }, async () => {
  const file = { format: mp4, label: 'The file' };
  const run = (bytes) => checkFormat(file, bytesReader(bytes), memorySource(bytes));
  assert.deepEqual(await run(MOVING_SQUARE), { ok: true });
  assert.equal((await run(joined(ftyp(), moov(track('soun'))))).message, 'The file has no video track.');
});
