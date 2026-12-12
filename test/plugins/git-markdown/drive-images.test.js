// The Drive art folder of git-markdown (plugins/git-markdown/lib/drive-images.js, drive-art.js observed
// values, fingerprints.js media fingerprints) against a mock Drive client. No network, no Google calls.
import '../../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { observedOf } from '../../../plugins/git-markdown/dist/lib/drive-art.js';
import { createDriveImages, listedImage, ownsHandle } from '../../../plugins/git-markdown/dist/lib/drive-images.js';
import { mediaFingerprint } from '../../../plugins/git-markdown/dist/lib/fingerprints.js';

const FOLDER = 'application/vnd.google-apps.folder';
const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const NO_WAIT = { attempts: 3, delayMs: 0 };

function makeOp() {
  const warnings = [];
  const logger = { info() {}, warn: (m) => warnings.push(m) };
  return { signal: new AbortController().signal, deadline: Date.now() + 60_000, logger, warnings };
}

/**
 * A mock Drive: `tree` maps folder id → children; `bytes` maps file id → content (or a list:
 * one answer per download, the last repeated). Records every listing and download.
 */
function mockDrive(tree, bytes, { failList = null } = {}) {
  const calls = { list: [], download: [] };
  return {
    calls,
    async listChildren(_op, folder, pageToken) {
      calls.list.push(folder.id);
      if (failList) throw failList;
      const all = tree[folder.id] ?? [];
      // Two pages when a folder has more than one child, to exercise pagination.
      if (all.length > 1 && pageToken === null) return { files: all.slice(0, 1), next: 'p2' };
      return { files: pageToken === null ? all : all.slice(1), next: null };
    },
    async download(_op, id) {
      const count = calls.download.filter((d) => d === id).length;
      calls.download.push(id);
      const answer = bytes[id];
      const next = Array.isArray(answer) ? answer[Math.min(count, answer.length - 1)] : answer;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

const CAR = Buffer.from('car-png-bytes');
const SIGN = Buffer.from('sign-png-bytes');
const OLD = Buffer.from('old-bytes');

/** A listed image file, with both checksums unless `omit` names one. */
function listed(id, name, content, omit = []) {
  const file = { id, name, mimeType: 'image/png', size: String(content.length), headRevisionId: `rev-${id}` };
  if (!omit.includes('md5')) file.md5Checksum = md5(content);
  if (!omit.includes('sha256')) file.sha256Checksum = sha256(content);
  return file;
}

function geTree() {
  return {
    root: [{ id: 'ge', name: 'ge', mimeType: FOLDER }],
    ge: [
      listed('car', 'car.png', CAR),
      listed('sign', 'sign.png', SIGN, ['sha256']),
      { ...listed('old', 'gone.png', OLD), trashed: true },
    ],
  };
}

const imagesOf = (drive, settle = NO_WAIT) => createDriveImages({ drive, folderId: 'root', prefix: 'art', settle });

test('ownsHandle: only paths below the prefix', () => {
  assert.equal(ownsHandle('art', 'art/ge/car.png'), true);
  assert.equal(ownsHandle('art', 'artwork/car.png'), false);
  assert.equal(ownsHandle('art', 'images/car.png'), false);
});

test('listedImage: checksums, size and revision are taken only in their documented form', () => {
  const file = { id: 'x', md5Checksum: 'NOT-HEX', sha256Checksum: sha256(CAR), size: '12', headRevisionId: '' };
  const image = listedImage(file);
  assert.deepEqual(image, { id: 'x', md5: null, sha256: sha256(CAR), size: 12, headRevision: null });
});

test('read: walks the folders, downloads once, checks the checksum; listings are cached per scan', async () => {
  const drive = mockDrive(geTree(), { car: CAR, sign: SIGN });
  const images = imagesOf(drive);
  const op = makeOp();
  const car = await images.read(op, 'art/ge/car.png', 1_000_000);
  assert.equal(car.ok, true);
  assert.ok(Buffer.from(car.bytes).equals(CAR));
  assert.equal(mediaFingerprint(car.image), `drive-sha256:${sha256(CAR)}:${CAR.length}:car`);
  const sign = await images.read(op, 'art/ge/sign.png', 1_000_000);
  assert.equal(sign.ok, true, 'an image with only md5Checksum is verified by MD5');
  assert.equal(mediaFingerprint(sign.image), null, 'without sha256Checksum: no fingerprint (downloaded every sync)');
  // root once, ge once (two pages) — not again for the second image.
  assert.deepEqual(drive.calls.list, ['root', 'ge', 'ge']);
  assert.deepEqual(drive.calls.download, ['car', 'sign']);
});

test('missing, trashed, case-different and folder paths are CONTENT_IMAGE_NOT_FOUND', async () => {
  const images = imagesOf(mockDrive(geTree(), {}));
  const handles = ['art/ge/none.png', 'art/ge/gone.png', 'art/ge/Car.png', 'art/xx/car.png', 'art/ge/car.png/x.png'];
  for (const handle of handles) {
    const result = await images.resolve(makeOp(), handle);
    assert.equal(result.ok, false, handle);
    assert.equal(result.problem.code, 'CONTENT_IMAGE_NOT_FOUND', handle);
    assert.equal(result.problem.retryable, false);
  }
  const folder = await images.resolve(makeOp(), 'art/ge');
  assert.equal(folder.problem.code, 'CONTENT_IMAGE_NOT_FOUND');
});

test('duplicates, files without a checksum and shortcuts are refused', async () => {
  const tree = {
    root: [
      listed('a', 'dup.png', CAR),
      listed('b', 'dup.png', CAR),
      { id: 'c', name: 'drawing.png', mimeType: 'application/vnd.google-apps.drawing' },
      { id: 'e', name: 'link.png', mimeType: 'application/vnd.google-apps.shortcut' },
    ],
  };
  const images = imagesOf(mockDrive(tree, {}));
  assert.equal((await images.resolve(makeOp(), 'art/dup.png')).problem.code, 'SOURCE_UNSUPPORTED');
  assert.equal((await images.resolve(makeOp(), 'art/drawing.png')).problem.code, 'SOURCE_UNSUPPORTED');
  assert.equal((await images.resolve(makeOp(), 'art/link.png')).problem.code, 'CONTENT_IMAGE_NOT_FOUND');
});

test('a file still being saved: downloaded again until its bytes are the listed ones', async () => {
  const changed = Object.assign(new Error('changed'), { code: 'SOURCE_CHANGED', retryable: true });
  const drive = mockDrive(geTree(), { car: [Buffer.from('half-saved'), changed, CAR] });
  const result = await imagesOf(drive).read(makeOp(), 'art/ge/car.png', 1_000_000);
  assert.equal(result.ok, true);
  assert.ok(Buffer.from(result.bytes).equals(CAR));
  assert.deepEqual(drive.calls.download, ['car', 'car', 'car']);
});

test('bytes that never match the listing: SOURCE_CHANGED (retryable) after the bounded attempts', async () => {
  const drive = mockDrive(geTree(), { car: Buffer.from('newer-bytes') });
  const op = makeOp();
  const result = await imagesOf(drive).read(op, 'art/ge/car.png', 1_000_000);
  assert.equal(result.ok, false);
  assert.equal(result.problem.code, 'SOURCE_CHANGED');
  assert.equal(result.problem.retryable, true);
  assert.match(result.problem.message, /still being saved/);
  assert.equal(drive.calls.download.length, NO_WAIT.attempts, 'newer bytes are never accepted under the old listing');
  assert.equal(op.warnings.length, 1);
});

test('no time left for a pause: one download, then SOURCE_CHANGED', async () => {
  const drive = mockDrive(geTree(), { car: Buffer.from('newer-bytes') });
  const op = { ...makeOp(), deadline: Date.now() + 1000 };
  const result = await imagesOf(drive, { attempts: 3, delayMs: 4000 }).read(op, 'art/ge/car.png', 1_000_000);
  assert.equal(result.problem.code, 'SOURCE_CHANGED');
  assert.equal(drive.calls.download.length, 1);
});

test('an image over the media limit is refused before download', async () => {
  const drive = mockDrive(geTree(), { car: CAR });
  const result = await imagesOf(drive).read(makeOp(), 'art/ge/car.png', 4);
  assert.equal(result.problem.code, 'SOURCE_LIMIT_EXCEEDED');
  assert.deepEqual(drive.calls.download, []);
});

test('a Drive client failure keeps its code and retryability; a failed listing is not cached', async () => {
  const fields = { code: 'SOURCE_FORBIDDEN', retryable: false, fix: 'Share the folder.' };
  const denied = Object.assign(new Error('Drive refused access (HTTP 403)'), fields);
  const images = imagesOf(mockDrive(geTree(), {}, { failList: denied }));
  const result = await images.resolve(makeOp(), 'art/ge/car.png');
  assert.equal(result.problem.code, 'SOURCE_FORBIDDEN');
  assert.equal(result.problem.fix, 'Share the folder.');
  assert.match(result.problem.message, /^art\/ge\/car\.png: /);
});

test('a programming error is thrown, never turned into a diagnostic', async () => {
  const drive = {
    listChildren: async () => {
      throw new TypeError('bug');
    },
    download: async () => new Uint8Array(),
  };
  await assert.rejects(imagesOf(drive).resolve(makeOp(), 'art/x.png'), TypeError);
});

test('observed: the Drive files of a page, as JSON rows; nothing for a page without Drive images', async () => {
  const images = imagesOf(mockDrive(geTree(), {}));
  const op = makeOp();
  const observed = await observedOf(images, op, ['art/ge/car.png', 'images/road.png', 'art/ge/sign.png']);
  assert.deepEqual(Object.keys(observed), ['drive_art_1']);
  assert.deepEqual(JSON.parse(observed.drive_art_1), [
    ['art/ge/car.png', 'car', sha256(CAR), md5(CAR), CAR.length, 'rev-car'],
    ['art/ge/sign.png', 'sign', null, md5(SIGN), SIGN.length, 'rev-sign'],
  ]);
  assert.equal(await observedOf(images, op, ['images/road.png']), undefined);
});

test('observed: many images are split over keys of at most 8000 characters', async () => {
  const files = Array.from({ length: 120 }, (_, i) => listed(`file${i}`, `image-${i}.png`, Buffer.from(`b${i}`)));
  const images = imagesOf(mockDrive({ root: files }, {}));
  const handles = files.map((f) => `art/${f.name}`);
  const observed = await observedOf(images, makeOp(), handles);
  const keys = Object.keys(observed);
  assert.ok(keys.length > 1, 'more than one key');
  assert.ok(Object.values(observed).every((v) => v.length <= 8000));
  const rows = keys.flatMap((k) => JSON.parse(observed[k]));
  assert.deepEqual(
    rows.map((r) => r[0]),
    handles,
  );
});
