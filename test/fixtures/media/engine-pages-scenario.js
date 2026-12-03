// One engine-mode publication of a gallery page (test/media/fixture-images.js
// plus text and a link that look like CDN image URLs) with a given engine
// build: its stored bodies, entry digests, media keys and the variant cache
// key of one source at each width. Shared by record-engine-pages.mjs (run on
// origin/main) and test/publish/engine-baseline.test.js (this build). Published with
// `media.loading: eager` (no loading attributes, the older bytes); older engines ignore the option.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { fixtureImages } from '../../media/fixture-images.js';

const CDN_LOOKALIKE = `https://media.example.net/cdn-cgi/image/width=480,format=auto,quality=80,metadata=none/media/${'a'.repeat(64)}.png`;

export async function engineScenario(engine) {
  const helpers = await import(path.join(engine, 'test/publish/helpers.js'));
  const { entryDigest } = await import(path.join(engine, 'node_modules/@foliwake/versioned-repository/dist/foliwake-records/records.js'));
  const { variantKeyOf, SHARP_VERSIONS } = await import(path.join(engine, 'dist/media/encode.js'));
  const { ws, store, publisher } = await helpers.setup({ imageLoading: 'eager' });
  try {
    const images = await fixtureImages();
    await mkdir(path.join(ws, 'content', 'gallery'), { recursive: true });
    for (const [name, bytes] of images) await writeFile(path.join(ws, 'content', 'gallery', name), bytes);
    const figures = [...images.keys()].map((name) => `![${name}](gallery/${name})`).join('\n\n');
    const text = `Text: ${CDN_LOOKALIKE} 480w. A [link](${CDN_LOOKALIKE}).`;
    await writeFile(path.join(ws, 'content', 'gallery.md'), `---\nid: gallery\npath: /gallery\ntitle: Gallery\n---\n\n# Gallery\n\n${text}\n\n${figures}\n`);
    const result = await publisher.publish({ pages: ['gallery'], requestedBy: 'owner' });
    if (result.state !== 'committed') throw new Error(`publish: ${JSON.stringify(result)}`);
    const { cr } = await helpers.live(store);
    const entries = {};
    for (const [entryPath, entry] of Object.entries(cr.entries).sort(([a], [b]) => (a < b ? -1 : 1))) {
      const body = (await store.get(`blobs/sha256/${entry.body.slice(7)}`)).body.toString('utf8');
      entries[entryPath] = { page_id: entry.page_id, body: entry.body, digest: entryDigest(entry, cr.html_contract), metadata: entry.metadata, media: entry.media, html: entry.page_id === 'gallery' ? body : undefined };
    }
    const source = { digest: 'b'.repeat(64), format: 'png' };
    const keys = Object.fromEntries([480, 960, 1600, 2000].map((w) => [w, variantKeyOf(source, w)]));
    return { platform: `${process.platform}-${process.arch}`, versions: SHARP_VERSIONS, entries, keys };
  } finally {
    publisher.close();
  }
}
