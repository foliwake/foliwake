// The on-disk variant cache (src/media/variant-cache.ts): a cached run yields
// exactly the keys and bytes of an uncached one, and a bad entry only costs an encode.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import sharp from 'sharp';

import { createLocalMediaProvider, createPublishMediaProvider } from '../../dist/media/index.js';
import { SHARP_VERSIONS, variantKeyOf, versionsFingerprint } from '../../dist/media/encode.js';
import { createVariantCache } from '../../dist/media/variant-cache.js';
import { sha256Hex } from '../../dist/shared/canonical.js';
import { withTimings } from '../../dist/observability/timings.js';
import { fixtureImages } from './fixture-images.js';

const MAIN = JSON.parse(await readFile(new URL('../fixtures/media/main-variants.json', import.meta.url), 'utf8'));
let IMAGES;
let dir;
let root;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-variant-cache-'));
  root = path.join(dir, 'content');
  await mkdir(root);
  const images = await fixtureImages();
  IMAGES = [...images.keys()];
  for (const [name, bytes] of images) await writeFile(path.join(root, name), bytes);
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

// Every description and artifact of one publish-provider run, plus its variant counters.
async function run(cacheDir) {
  let totals;
  const result = await withTimings(
    'test',
    async () => {
      const media = createPublishMediaProvider({ contentRoot: root, ...(cacheDir ? { cacheDir } : {}) });
      const described = await Promise.all(IMAGES.map((name) => media.describe(name)));
      const artifacts = media.artifacts().sort((a, b) => (a.key < b.key ? -1 : 1));
      return { described, artifacts };
    },
    (report) => {
      totals = report.totals;
    },
  );
  return { ...result, totals, encoded: totals['media.variants.encoded'] ?? 0, cached: totals['media.variants.cached'] ?? 0 };
}

const entries = async (cacheDir) => (await readdir(cacheDir, { recursive: true })).filter((name) => /\.(jpg|png|gif|webp|avif)$/.test(name)).map((name) => path.join(cacheDir, name));

test('a cached run yields the same descriptions, keys and bytes as an uncached one', async () => {
  const cacheDir = path.join(dir, 'cache-same');
  const uncached = await run(null);
  const cold = await run(cacheDir);
  const warm = await run(cacheDir);
  const variants = 2 + 3 + 1 + 2 + 3;
  assert.equal(uncached.artifacts.length, variants - 1, 'the heavier WebP stays in the cache only');
  assert.deepEqual(
    uncached.described.map(({ srcset }) => srcset.map(({ width }) => width)),
    [[480, 900], [480, 960, 1000], [300], [500], [480, 960, 1100]],
  );
  assert.equal((await sharp(await readFile(path.join(root, 'anim.gif')), { animated: true }).metadata()).pages, 3, 'a real animation');
  for (const other of [cold, warm]) {
    assert.deepEqual(other.described, uncached.described);
    assert.deepEqual(other.artifacts, uncached.artifacts);
  }
  assert.deepEqual([uncached.encoded, uncached.cached], [variants, 0]);
  assert.deepEqual([cold.encoded, cold.cached], [variants, 0]);
  assert.deepEqual([warm.encoded, warm.cached], [0, variants], 'nothing is encoded again');
  assert.equal((await entries(cacheDir)).length, variants);
  // Privacy: the cache holds only the stripped variants, never a source.
  const sources = await Promise.all(IMAGES.map((name) => readFile(path.join(root, name))));
  for (const file of await entries(cacheDir)) {
    const bytes = await readFile(file);
    assert.ok(!sources.some((source) => source.equals(bytes)), 'no original in the cache');
    assert.equal((await sharp(bytes).metadata()).exif, undefined, 'metadata stripped');
  }
});

test('cold and warm cached runs give exactly the recorded variants and their digests', async (t) => {
  const here = `${process.platform}-${process.arch}`;
  if (MAIN.platform !== here || MAIN.versions !== SHARP_VERSIONS) {
    t.skip(
      `Reference recorded on ${MAIN.platform} with other library versions. ` +
        'Re-record with node test/fixtures/media/record-main-variants.mjs .',
    );
    return;
  }
  const sources = Object.fromEntries(await Promise.all(IMAGES.map(async (name) => [name, sha256Hex(await readFile(path.join(root, name)))])));
  assert.deepEqual(sources, MAIN.sources, 'the same source images');
  const cacheDir = path.join(dir, 'cache-main');
  const cold = await run(cacheDir);
  const warm = await run(cacheDir);
  assert.deepEqual([cold.cached, warm.encoded], [0, 0], 'cold encodes, warm reads the cache');
  for (const result of [cold, warm]) {
    assert.deepEqual(Object.fromEntries(IMAGES.map((name, i) => [name, result.described[i]])), MAIN.described);
    for (const artifact of result.artifacts) {
      assert.equal(artifact.key, `media/${sha256Hex(artifact.bytes)}${path.extname(artifact.key)}`);
    }
  }
});

test('the dev server and publication share entries: same bytes from either side', async () => {
  const cacheDir = path.join(dir, 'cache-shared');
  const published = await run(cacheDir);
  const local = createLocalMediaProvider({ contentRoot: root, cacheDir });
  const served = await local.variant({ relativePath: 'shot.png', width: 960 });
  assert.equal(local.stats.cacheHits, 1, 'the published variant is reused by the dev server');
  assert.ok(published.artifacts.some((artifact) => artifact.bytes.equals(served.bytes)));
});

test('corrupt, truncated or unverified entries fall back to encoding and are repaired', async () => {
  const cacheDir = path.join(dir, 'cache-corrupt');
  const reference = await run(cacheDir);
  const [first, second, third] = await entries(cacheDir);
  await writeFile(first, Buffer.from('not the variant'));
  await writeFile(second, (await readFile(second)).subarray(0, 10));
  await rm(`${third}.sha256`);
  const repaired = await run(cacheDir);
  assert.deepEqual(repaired.artifacts, reference.artifacts);
  assert.deepEqual(repaired.described, reference.described);
  assert.equal(repaired.encoded, 3);
  const again = await run(cacheDir);
  assert.equal(again.encoded, 0, 'the repaired entries are used');
});

test('prune keeps the cache within its budget, least recently used first', async () => {
  const cacheDir = path.join(dir, 'cache-prune');
  await run(cacheDir);
  const files = await entries(cacheDir);
  const sizes = await Promise.all(files.map(async (file) => (await stat(file)).size));
  // Age every entry, then make one recent: a budget that fits only it keeps only it.
  const old = new Date(Date.now() - 86_400_000);
  for (const file of files) await utimes(file, old, old);
  const now = new Date();
  await utimes(files[0], now, now);
  const kept = sizes[0] + (await stat(`${files[0]}.sha256`)).size; // trimmed to 90 % of the budget
  await createVariantCache({ dir: cacheDir, maxBytes: Math.ceil(kept / 0.9) }).prune();
  assert.deepEqual(await entries(cacheDir), [files[0]]);
  const sidecars = (await readdir(cacheDir, { recursive: true })).filter((name) => name.endsWith('.sha256'));
  assert.equal(sidecars.length, 1);
  // A pruned cache still gives the same output.
  assert.deepEqual((await run(cacheDir)).artifacts, (await run(null)).artifacts);
});

test('the cache key covers every library version and the encoder settings', async () => {
  assert.equal(versionsFingerprint({ webp: '1.6.0', aom: '3.15.1', vips: '8.18.7' }), 'aom-3.15.1+vips-8.18.7+webp-1.6.0', 'sorted by name');
  for (const library of ['sharp', 'vips', 'mozjpeg', 'png', 'webp', 'aom', 'heif', 'cgif']) {
    assert.ok(SHARP_VERSIONS.split('+').some((entry) => entry.startsWith(`${library}-`)), `${library} is fingerprinted`);
  }
  const cacheDir = path.join(dir, 'cache-keys');
  await run(cacheDir);
  const names = new Set((await entries(cacheDir)).map((file) => path.basename(file, path.extname(file))));
  const source = { digest: sha256Hex(await readFile(path.join(root, 'shot.png'))), format: 'png' };
  const key = variantKeyOf(source, 960);
  assert.ok(names.has(key), 'entries are named by variantKeyOf');
  const otherCodec = SHARP_VERSIONS.replace(/(^|\+)png-[^+]*/, '$1png-0.0.0-other');
  assert.notEqual(otherCodec, SHARP_VERSIONS);
  const changed = [
    variantKeyOf(source, 960, { versions: otherCodec }),
    variantKeyOf(source, 960, { options: { compressionLevel: 8, adaptiveFiltering: false, palette: false } }),
    variantKeyOf(source, 1600),
    variantKeyOf({ ...source, digest: '0'.repeat(64) }, 960),
  ];
  for (const other of changed) assert.ok(!names.has(other) && other !== key, 'a changed codec, setting, width or source misses');
});

const folderBytes = async (cacheDir) => {
  let total = 0;
  for (const name of await readdir(cacheDir, { recursive: true })) {
    const info = await stat(path.join(cacheDir, name));
    if (info.isFile()) total += info.size;
  }
  return total;
};

test('every write keeps the folder within the budget, sidecars and temp files included', async () => {
  const cacheDir = path.join(dir, 'cache-bound');
  const entry = Buffer.alloc(1000, 7);
  const cache = createVariantCache({ dir: cacheDir, maxBytes: 3500 });
  for (let i = 0; i < 10; i++) {
    await cache.write(`${String(i).padStart(2, '0')}${'a'.repeat(62)}`, '.png', Buffer.concat([entry, Buffer.from([i])]));
    assert.ok((await folderBytes(cacheDir)) <= 3500, `within budget after write ${i}`);
  }
  assert.ok(await cache.read(`09${'a'.repeat(62)}`, '.png'), 'the newest entry is kept');
  // A temp file of another writer still in progress counts too (an old one is removed).
  await writeFile(path.join(cacheDir, '09', 'in-progress.png.123.1.tmp'), Buffer.alloc(2000));
  await cache.prune();
  assert.ok((await folderBytes(cacheDir)) <= 3500 * 0.9);
  assert.equal((await entries(cacheDir)).length, 1);
});

test('cache failures never fail a render: unreadable entries, an unlistable or unwritable folder', { skip: process.getuid?.() === 0 && 'root ignores file modes' }, async () => {
  const reference = await run(null);
  const cacheDir = path.join(dir, 'cache-failing');
  await run(cacheDir);
  const [unreadable] = await entries(cacheDir);
  await chmod(unreadable, 0o000);
  const readFailed = await run(cacheDir);
  assert.deepEqual(readFailed.artifacts, reference.artifacts);
  assert.equal(readFailed.totals['media.cache.read-failed'], 1, 'the unreadable entry is a miss');
  await rm(cacheDir, { recursive: true, force: true });

  // Listing fails (no read permission): every write still lands, the trim is skipped.
  await mkdir(cacheDir, { mode: 0o300 });
  try {
    const trimFailed = await run(cacheDir);
    assert.deepEqual(trimFailed.artifacts, reference.artifacts);
    assert.equal(trimFailed.encoded, reference.encoded);
    assert.ok(trimFailed.totals['media.cache.trim-failed'] >= 1, 'the failed trim is counted');
    // Nothing can be written: the run encodes as without a cache.
    await chmod(cacheDir, 0o500);
    const writeFailed = await run(path.join(cacheDir, 'sub'));
    assert.deepEqual(writeFailed.artifacts, reference.artifacts);
    assert.ok(writeFailed.totals['media.cache.write-failed'] >= 1);
  } finally {
    await chmod(cacheDir, 0o700);
  }
});

async function pattern(width, height) {
  const raw = { width, height, channels: 3 };
  const pixels = Buffer.alloc(raw.width * raw.height * raw.channels);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 7919) % 251;
  return sharp(pixels, { raw }).png().toBuffer();
}

test('keep a heavier width if skipping it would more than quadruple the pixels decoded', async () => {
  const relativePath = 'wide.png';
  await writeFile(path.join(root, relativePath), await pattern(1921, 256));
  const media = createPublishMediaProvider({ contentRoot: root });
  const image = await media.describe(relativePath);
  // The 1600 px file drops out. At 960 × 128 the next offer is now just over four times as many pixels.
  assert.deepEqual(
    image.srcset.map(({ width }) => width),
    [480, 960, 1921],
  );
  const [small, medium, full] = media.artifacts();
  assert.ok(small.bytes.length < medium.bytes.length && medium.bytes.length > full.bytes.length);
});

test('skip consecutive heavier PNGs up to exactly four times the pixels on both sources', async () => {
  const bytes = await pattern(1920, 256);
  const relativePath = 'pattern.png';
  await writeFile(path.join(root, relativePath), bytes);
  const options = { contentRoot: root, cacheDir: path.join(dir, 'pattern') };
  const local = createLocalMediaProvider(options);
  const variants = await Promise.all([480, 960, 1600, 1920].map((width) => local.variant({ relativePath, width })));
  const [small, medium, large, full] = variants.map((variant) => variant.bytes);
  assert.ok(small.length < full.length && full.length < medium.length && medium.length < large.length);
  assert.ok(medium.length < bytes.length, 'the private upload would give a different comparison');
  const original = { sha256: sha256Hex(bytes), read: async () => bytes, ext: '.png', label: relativePath };
  const url = (file) => `/media/${sha256Hex(file)}.png`;
  for (const catalog of [false, true]) {
    const media = createPublishMediaProvider(options);
    const image = catalog ? await media.describeOriginal(original) : await media.describe(relativePath);
    assert.deepEqual(image, {
      ok: true,
      width: 1920,
      height: 256,
      src: url(full),
      srcset: [
        { width: 480, url: url(small) },
        { width: 1920, url: url(full) },
      ],
    });
    assert.deepEqual(
      media.artifacts().map((file) => file.bytes),
      [small, full],
    );
  }
});
