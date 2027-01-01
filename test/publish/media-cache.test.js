// Previews and publications reuse the state directory's variant cache
// (<stateDir>/cache/media): same store keys, same bytes, same HTML as without it.
import assert from 'node:assert/strict';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import sharp from 'sharp';

import { sha256Hex } from '../../dist/shared/canonical.js';
import { withTimings } from '../../dist/observability/timings.js';
import { fixtureImages } from '../media/fixture-images.js';
import { cleanupAll, live, setup } from './helpers.js';

after(cleanupAll);

const PAGES = ['home', 'gallery-a', 'gallery-b', 'gallery-c', 'gallery-d'];

// Gallery pages: the first one's image is large (slow to encode cold, instant warm), so the
// pages, which render a few at once, finish in another order cold than warm.
async function addGalleries(ws) {
  const images = [...(await fixtureImages())];
  const raw = Buffer.alloc(2400 * 1600 * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919) % 251;
  images.unshift([
    'large.png',
    await sharp(raw, { raw: { width: 2400, height: 1600, channels: 3 } })
      .png()
      .toBuffer(),
  ]);
  await mkdir(path.join(ws, 'content', 'gallery'), { recursive: true });
  for (const [name, bytes] of images) await writeFile(path.join(ws, 'content', 'gallery', name), bytes);
  for (const [index, letter] of ['a', 'b', 'c', 'd'].entries()) {
    const figures = images.filter((_, i) => i % 4 === index).map(([name]) => `![${name}](gallery/${name})`);
    await writeFile(
      path.join(ws, 'content', `gallery-${letter}.md`),
      `---\nid: gallery-${letter}\npath: /gallery-${letter}\ntitle: Gallery ${letter}\n---\n\n` +
        `# Gallery ${letter}\n\n${figures.join('\n\n')}\n`,
    );
  }
}

// Publishes PAGES and returns everything a visitor can get from them, plus the variant counters.
async function publishAll({ ws, store, publisher }) {
  let totals;
  const result = await withTimings(
    'test',
    () => publisher.publish({ pages: PAGES, requestedBy: 'owner' }),
    (report) => {
      totals = report.totals;
    },
  );
  assert.equal(result.state, 'committed');
  const { sr, cr } = await live(store);
  const bodies = await Promise.all(
    Object.values(cr.entries).map(async (entry) =>
      (await store.get(`blobs/sha256/${entry.body.slice(7)}`)).body.toString('utf8'),
    ),
  );
  const keys = [...new Set(Object.values(cr.entries).flatMap((entry) => entry.media))].sort();
  const media = await Promise.all(keys.map(async (key) => [key, (await store.get(key)).body]));
  publisher.close();
  return {
    ws,
    contentRelease: sr.content_release,
    entries: cr.entries,
    bodies,
    media,
    encoded: totals['media.variants.encoded'] ?? 0,
    cached: totals['media.variants.cached'] ?? 0,
  };
}

async function rejectedFiles(cacheDir, files, publication) {
  const uploaded = new Set(publication.media.map(([key]) => key));
  const missing = [];
  for (const file of files) {
    const bytes = await readFile(path.join(cacheDir, file));
    const key = `media/${sha256Hex(bytes)}${path.extname(file)}`;
    if (uploaded.has(key)) continue;
    const { width, format } = await sharp(bytes).metadata();
    missing.push(`${width}.${format}`);
  }
  return missing.sort();
}

test('a cached publication is identical to an uncached one: same content release, HTML, keys and bytes', async () => {
  const coldSite = await setup();
  await addGalleries(coldSite.ws);
  const cold = await publishAll(coldSite);
  const cacheDir = path.join(cold.ws, '.foliwake', 'cache', 'media');
  const files = (await readdir(cacheDir, { recursive: true })).filter((name) =>
    /\.(jpg|png|gif|webp|avif)$/.test(name),
  );
  assert.equal(files.length, cold.encoded, 'every encode is cached');
  assert.equal(cold.media.length, 15);
  assert.deepEqual(await rejectedFiles(cacheDir, files, cold), ['1600.png', '480.webp']);
  assert.deepEqual([cold.encoded > 0, cold.cached], [true, 0]);

  // A second site state with that cache: nothing is encoded, and the output is the same.
  const warmSite = await setup();
  await addGalleries(warmSite.ws);
  await cp(cacheDir, path.join(warmSite.ws, '.foliwake', 'cache', 'media'), { recursive: true });
  const warm = await publishAll(warmSite);
  assert.deepEqual([warm.encoded, warm.cached], [0, cold.encoded + cold.cached]);
  for (const site of [coldSite, warmSite]) {
    const uploaded = site.store
      .keys()
      .filter((key) => key.startsWith('media/'))
      .sort();
    assert.deepEqual(
      uploaded,
      cold.media.map(([key]) => key),
    );
  }
  assert.equal(warm.contentRelease, cold.contentRelease, 'same content release ID');
  assert.deepEqual(warm.entries, cold.entries);
  assert.deepEqual(warm.bodies, cold.bodies, 'same HTML');
  assert.deepEqual(warm.media, cold.media, 'same keys and bytes');
});
