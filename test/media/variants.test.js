// Image variants.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import sharp from 'sharp';

import { IMAGE_SIZES, VARIANT_WIDTHS, createLocalMediaProvider, createPublishMediaProvider, variantWidths } from '../../dist/media/index.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
let dir;
let root;
const originals = new Map();

function gradient(width, height) {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 255) / width;
      raw[i + 1] = (y * 255) / height;
      raw[i + 2] = 90;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } });
}

async function put(name, bytes) {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
  originals.set(name, bytes);
}

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-media-test-'));
  root = path.join(dir, 'content');
  await mkdir(root);
  // 2000×1000 JPEG with EXIF (incl. GPS-like private text) and an ICC profile.
  await put(
    'big.jpg',
    await gradient(2000, 1000)
      .withMetadata({ orientation: 1 })
      .withIccProfile('p3')
      .withExif({ IFD0: { Copyright: 'SECRET-OWNER', ImageDescription: 'private' } })
      .jpeg()
      .toBuffer(),
  );
  // Stored 200×100 with EXIF orientation 6 (rotate 90°): displayed 100×200.
  await put('rotated.jpg', await gradient(200, 100).withMetadata({ orientation: 6 }).jpeg().toBuffer());
  await put('small.png', await gradient(300, 200).png().toBuffer());
  await put('exact.webp', await gradient(960, 300).webp().toBuffer());
  await put('pic.avif', await gradient(1000, 500).avif().toBuffer());
  await put('anim.gif', await gradient(2000, 100).gif().toBuffer());
  await put('broken.jpg', Buffer.from('this is not an image at all'));
  const full = await gradient(400, 300).jpeg().toBuffer();
  await put('truncated.jpg', full.subarray(0, Math.floor(full.length / 2)));
  await put('lying.png', await gradient(50, 50).jpeg().toBuffer());
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('variantWidths: 480/960/1600 below the original plus the original; never upscaled; GIF one size', () => {
  assert.deepEqual(VARIANT_WIDTHS, [480, 960, 1600]);
  assert.deepEqual(variantWidths(2000, 'jpeg'), [480, 960, 1600, 2000]);
  assert.deepEqual(variantWidths(960, 'jpeg'), [480, 960]);
  assert.deepEqual(variantWidths(961, 'png'), [480, 960, 961]);
  assert.deepEqual(variantWidths(300, 'png'), [300]);
  assert.deepEqual(variantWidths(2000, 'gif'), [2000]);
  assert.equal(IMAGE_SIZES, '(max-width: 68rem) 100vw, 68rem');
});

test('publish provider: every variant re-encoded at its width, same format, keyed by variant digest', async () => {
  const media = createPublishMediaProvider({ contentRoot: root });
  const d = await media.describe('big.jpg');
  assert.equal(d.ok, true);
  assert.equal(d.width, 2000);
  assert.equal(d.height, 1000);
  assert.deepEqual(d.srcset.map((v) => v.width), [480, 960, 1600, 2000]);
  assert.equal(d.src, d.srcset.at(-1).url, 'src = largest variant');
  const artifacts = media.artifacts();
  assert.equal(artifacts.length, 4);
  for (const [index, artifact] of artifacts.entries()) {
    assert.equal(artifact.key, `media/${sha(artifact.bytes)}.jpg`);
    assert.equal(`/${artifact.key}`, d.srcset[index].url);
    assert.equal(artifact.contentType, 'image/jpeg');
    const meta = await sharp(artifact.bytes).metadata();
    assert.equal(meta.format, 'jpeg');
    assert.equal(meta.width, d.srcset[index].width);
    assert.equal(meta.height, d.srcset[index].width / 2);
    assert.notDeepEqual(artifact.bytes, originals.get('big.jpg'), 'never the original bytes');
  }
});

test('metadata is stripped: no EXIF, XMP, IPTC or ICC profile in any variant', async () => {
  const source = await sharp(originals.get('big.jpg')).metadata();
  assert.ok(source.exif && source.icc, 'the source really has EXIF and ICC');
  const media = createPublishMediaProvider({ contentRoot: root });
  await media.describe('big.jpg');
  for (const artifact of media.artifacts()) {
    const meta = await sharp(artifact.bytes).metadata();
    assert.equal(meta.exif, undefined);
    assert.equal(meta.icc, undefined);
    assert.equal(meta.xmp, undefined);
    assert.equal(meta.iptc, undefined);
    assert.equal(meta.orientation, undefined);
    assert.ok(!artifact.bytes.includes('SECRET-OWNER'));
  }
});

test('EXIF orientation is applied: width/height are the oriented dimensions', async () => {
  const media = createPublishMediaProvider({ contentRoot: root });
  const d = await media.describe('rotated.jpg');
  assert.deepEqual([d.width, d.height], [100, 200]);
  assert.deepEqual(d.srcset.map((v) => v.width), [100]);
  const meta = await sharp(media.artifacts()[0].bytes).metadata();
  assert.deepEqual([meta.width, meta.height, meta.orientation], [100, 200, undefined]);
});

test('no upscaling: small images get only their own width; formats are kept', async () => {
  const media = createPublishMediaProvider({ contentRoot: root });
  const png = await media.describe('small.png');
  assert.deepEqual(png.srcset.map((v) => v.width), [300]);
  assert.match(png.src, /^\/media\/[0-9a-f]{64}\.png$/);
  const webp = await media.describe('exact.webp');
  assert.deepEqual(webp.srcset.map((v) => v.width), [480, 960]);
  const avif = await media.describe('pic.avif');
  assert.deepEqual(avif.srcset.map((v) => v.width), [480, 960, 1000]);
  const formats = {};
  for (const artifact of media.artifacts()) {
    formats[path.extname(artifact.key)] = [...(formats[path.extname(artifact.key)] ?? []), (await sharp(artifact.bytes).metadata()).format];
  }
  assert.deepEqual(formats, { '.png': ['png'], '.webp': ['webp', 'webp'], '.avif': ['heif', 'heif', 'heif'] });
  for (const artifact of media.artifacts()) {
    const ext = path.extname(artifact.key);
    assert.equal(artifact.contentType, { '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif' }[ext]);
  }
});

test('GIF: one original-size re-encode, no resizing', async () => {
  const media = createPublishMediaProvider({ contentRoot: root });
  const d = await media.describe('anim.gif');
  assert.deepEqual([d.width, d.height], [2000, 100]);
  assert.deepEqual(d.srcset.map((v) => v.width), [2000]);
  const [artifact] = media.artifacts();
  assert.equal(artifact.contentType, 'image/gif');
  assert.notDeepEqual(artifact.bytes, originals.get('anim.gif'));
  const meta = await sharp(artifact.bytes).metadata();
  assert.deepEqual([meta.format, meta.width], ['gif', 2000]);
});

test('deterministic: identical bytes across providers and runs', async () => {
  const a = createPublishMediaProvider({ contentRoot: root });
  const b = createPublishMediaProvider({ contentRoot: root, keyPrefix: 'preview/' });
  for (const name of ['big.jpg', 'rotated.jpg', 'small.png', 'exact.webp', 'pic.avif', 'anim.gif']) {
    const da = await a.describe(name);
    const db = await b.describe(name);
    assert.deepEqual(db, da, `${name}: same URLs regardless of key prefix`);
  }
  const keysA = a.artifacts().map((x) => [x.key, sha(x.bytes)]);
  const keysB = b.artifacts().map((x) => [x.key.replace(/^preview\//, ''), sha(x.bytes)]);
  assert.deepEqual(keysB, keysA);
  assert.ok(b.artifacts().every((x) => x.key.startsWith('preview/media/')));
  assert.throws(() => createPublishMediaProvider({ contentRoot: root, keyPrefix: 'other/' }), TypeError);
});

test('limits: bytes and decoded pixels → CONTENT_IMAGE_TOO_LARGE (lowered through options)', async () => {
  const bytesLimited = createPublishMediaProvider({ contentRoot: root, limits: { maxBytes: 100 } });
  const tooBig = await bytesLimited.describe('small.png');
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.code, 'CONTENT_IMAGE_TOO_LARGE');
  assert.match(tooBig.message, /MiB/);
  const pixelLimited = createPublishMediaProvider({ contentRoot: root, limits: { maxPixels: 300 * 200 - 1 } });
  const tooMany = await pixelLimited.describe('small.png');
  assert.deepEqual([tooMany.ok, tooMany.code], [false, 'CONTENT_IMAGE_TOO_LARGE']);
  assert.match(tooMany.message, /MP/);
  assert.equal((await createPublishMediaProvider({ contentRoot: root, limits: { maxPixels: 300 * 200 } }).describe('small.png')).ok, true);
  const local = createLocalMediaProvider({ contentRoot: root, cacheDir: path.join(dir, 'cache-limits'), limits: { maxPixels: 10 } });
  assert.equal((await local.describe('small.png')).code, 'CONTENT_IMAGE_TOO_LARGE');
  assert.deepEqual(await local.variant({ relativePath: 'small.png', width: 300 }), { ok: false, code: 'CONTENT_IMAGE_TOO_LARGE' });
  assert.equal(bytesLimited.artifacts().length, 0);
  // Defaults: 20 MiB, 40 MP.
  assert.deepEqual({ ...createPublishMediaProvider({ contentRoot: root }).limits }, { maxBytes: 20 * 1024 * 1024, maxPixels: 40_000_000 });
});

test('undecodable, truncated or mislabeled files → CONTENT_IMAGE_DECODE (local and publish)', async () => {
  const local = createLocalMediaProvider({ contentRoot: root, cacheDir: path.join(dir, 'cache-decode') });
  const publish = createPublishMediaProvider({ contentRoot: root });
  for (const name of ['broken.jpg', 'truncated.jpg', 'lying.png']) {
    const l = await local.describe(name);
    const p = await publish.describe(name);
    assert.deepEqual([l.ok, l.code], [false, 'CONTENT_IMAGE_DECODE'], `local ${name}`);
    assert.deepEqual([p.ok, p.code], [false, 'CONTENT_IMAGE_DECODE'], `publish ${name}`);
    assert.ok(l.message.includes(JSON.stringify(name)), l.message);
  }
  assert.equal(publish.artifacts().length, 0);
});

test('local provider: /media/<path>?w=<width> URLs; variants generated on demand and cached', async () => {
  const cacheDir = path.join(dir, 'cache-local');
  const local = createLocalMediaProvider({ contentRoot: root, cacheDir });
  const d = await local.describe('big.jpg');
  assert.deepEqual(d, {
    ok: true,
    width: 2000,
    height: 1000,
    src: '/media/big.jpg?w=2000',
    srcset: [480, 960, 1600, 2000].map((width) => ({ width, url: `/media/big.jpg?w=${width}` })),
  });
  await assert.rejects(readdir(cacheDir), { code: 'ENOENT' }, 'describe writes nothing');

  const miss = await local.variant({ relativePath: 'big.jpg', width: 960 });
  assert.equal(miss.ok, true);
  assert.equal(miss.contentType, 'image/jpeg');
  assert.equal((await sharp(miss.bytes).metadata()).width, 960);
  assert.deepEqual(local.stats, { cacheHits: 0, cacheMisses: 1 });
  const hit = await local.variant({ relativePath: 'big.jpg', width: 960 });
  assert.deepEqual(hit.bytes, miss.bytes);
  assert.deepEqual(local.stats, { cacheHits: 1, cacheMisses: 1 });

  // A second provider over the same cache hits too; bytes equal the publish variant.
  const other = createLocalMediaProvider({ contentRoot: root, cacheDir });
  assert.deepEqual((await other.variant({ relativePath: 'big.jpg', width: 960 })).bytes, miss.bytes);
  assert.deepEqual(other.stats, { cacheHits: 1, cacheMisses: 0 });
  const publish = createPublishMediaProvider({ contentRoot: root });
  const pd = await publish.describe('big.jpg');
  assert.equal(pd.srcset[1].url, `/media/${sha(miss.bytes)}.jpg`, 'local and published variant bytes are identical');

  // Only complete files in the cache: no temp files left behind.
  const files = (await readdir(cacheDir, { recursive: true })).filter((f) => f.endsWith('.jpg') || f.endsWith('.tmp'));
  assert.equal(files.length, 1);
  assert.ok(files[0].endsWith('.jpg'));

  // Changing the source bytes changes the cache key (miss), even at the same path.
  await put('big.jpg', await gradient(2000, 1000).jpeg({ quality: 50 }).toBuffer());
  const changed = await other.variant({ relativePath: 'big.jpg', width: 960 });
  assert.notDeepEqual(changed.bytes, miss.bytes);
  assert.deepEqual(other.stats, { cacheHits: 1, cacheMisses: 1 });
});

test('local provider: never the original; unknown widths and bad paths are refused', async () => {
  const local = createLocalMediaProvider({ contentRoot: root, cacheDir: path.join(dir, 'cache-refuse') });
  assert.deepEqual(await local.variant({ relativePath: 'small.png', width: 480 }), { ok: false, code: 'MEDIA_VARIANT_UNKNOWN' }, 'no upscaled variant');
  assert.deepEqual(await local.variant({ relativePath: 'small.png', width: undefined }), { ok: false, code: 'MEDIA_VARIANT_UNKNOWN' });
  assert.deepEqual(await local.variant({ relativePath: 'small.png', width: '300' }), { ok: false, code: 'MEDIA_VARIANT_UNKNOWN' });
  const own = await local.variant({ relativePath: 'small.png', width: 300 });
  assert.equal(own.ok, true);
  assert.notDeepEqual(own.bytes, originals.get('small.png'), 'the original-width variant is a re-encode');
  assert.equal((await local.variant({ relativePath: '../outside.jpg', width: 1 })).code, 'CONTENT_IMAGE_PATH');
  assert.equal((await local.variant({ relativePath: 'missing.jpg', width: 1 })).code, 'CONTENT_IMAGE_NOT_FOUND');
  assert.equal((await local.describe('notes.svg')).code, 'CONTENT_IMAGE_TYPE');
});

test('in-root symlink to an extensionless target: format comes from the reference; no crash', async () => {
  // The resolved target had no extension, so the format was undefined and buildSite threw.
  const { symlink } = await import('node:fs/promises');
  await writeFile(path.join(root, 'image-bytes'), await gradient(600, 300).jpeg().toBuffer());
  await symlink('image-bytes', path.join(root, 'photo.jpg'));
  for (const provider of [createLocalMediaProvider({ contentRoot: root, cacheDir: path.join(dir, 'cache-symlink') }), createPublishMediaProvider({ contentRoot: root })]) {
    const described = await provider.describe('photo.jpg');
    assert.equal(described.ok, true, JSON.stringify(described));
    assert.deepEqual([described.width, described.height], [600, 300]);
  }

  // Through buildSite: one such image must never abort validation of the whole site.
  const { buildSite } = await import('../../dist/content/index.js');
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'symlink-site-'));
  try {
    await mkdir(path.join(cwd, 'content'));
    await writeFile(path.join(cwd, 'content', 'bytes'), await gradient(100, 50).jpeg().toBuffer());
    await symlink('bytes', path.join(cwd, 'content', 'pic.jpg'));
    await writeFile(path.join(cwd, 'content', 'a.md'), '---\nid: a\npath: /a\ntitle: A\n---\n\n# A\n\n![Pic](./pic.jpg)\n');
    await writeFile(path.join(cwd, 'content', 'b.md'), '---\nid: b\npath: /b\ntitle: B\n---\n\n# B\n');
    const site = await buildSite({ cwd });
    assert.equal(site.pages.length, 2);
    assert.deepEqual(site.diagnostics.filter((d) => d.severity === 'error'), []);
    assert.match(site.pages.find((p) => p.id === 'a').body, /srcset=/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
