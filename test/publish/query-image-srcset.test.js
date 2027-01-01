// The computed index property `image.srcset` (docs/contracts/releases-delivery.md §3.7): the sizes of the page image,
// recorded with the entry when the page is compiled, and served as a page of the same channel would have them.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { cdnImageUrl } from '@foliwake/release-formats/media-urls';
import { parseQueryConfig } from '@foliwake/release-formats/query';
import sharp from 'sharp';

import { operationResult } from '../../dist/core/operation-result.js';
import { scrubberFor } from '../../dist/core/scrub.js';
import { comparePrepared } from '../../dist/publish/expected-version.js';
import { buildIndexes } from '../../dist/publish/indexes.js';
import { T, codeOf, done, picture, previewed } from '../catalog/asset-site.js';
import {
  COLOURS,
  COVER,
  PREFIX,
  TARGET,
  TITLES,
  by,
  column,
  indexAt,
  pictureSite,
  publish,
  queryOf,
  recorded,
  releaseAt,
  releasedCode,
  siteYaml,
} from './query-image-site.js';

const SRCSET = queryOf(['title', 'image.src', 'image.srcset']);
const EVERY_PAGE = SRCSET.replace('["/cover", "/photo", "/plain"]', '["/**"]');
const CODE = { 'query.yaml': SRCSET };
const WITH_PREFIX = { ...CODE, 'site.yaml': siteYaml(PREFIX) };
const CDN = 'https://media.example.test';
const cdnAt = (cdnBase) => ({ by: 'cdn', cdnBase });
const MEDIA_URL = /^\/media\/[0-9a-f]{64}\.[a-z]+$/;

async function withSite(options, run) {
  const site = await pictureSite({ code: CODE, ...options });
  try {
    await run(site);
  } finally {
    await site.close();
  }
}

/** The cell as a browser reads it: "<url> <width>w" with ", " between two candidates. */
const candidatesOf = (cell) =>
  cell.split(', ').map((candidate) => {
    const [url, descriptor] = candidate.split(' ');
    return { url, width: Number(/^(\d+)w$/.exec(descriptor)[1]) };
  });
const widthsOf = (cell) => candidatesOf(cell).map(({ width }) => width);

/** Makes the picture of `cover` one of this width. */
const coverOf = async (site, width, colour = COLOURS.red) =>
  site.editor.replace(site.item, await picture(width, 2, colour));

test(
  'a page image and the same picture in the body offer identical widths at each breakpoint, including ties',
  T,
  async () => {
    // At one pixel over each breakpoint these flat PNGs tie with the next smaller encode.
    const sizes = {
      24: [24],
      480: [480],
      481: [481],
      960: [480, 960],
      961: [480, 961],
      1600: [480, 960, 1600],
      1601: [480, 960, 1601],
    };
    await withSite({ code: { 'query.yaml': EVERY_PAGE } }, async (site) => {
      const pages = Object.keys(sizes).map((width) => `w${width}`);
      for (const [index, id] of pages.entries()) {
        const width = Number(id.slice(1));
        await site.editor.create(`sizes/${id}`, await picture(width, 2, { r: index, g: 90, b: 90 }), { en: 'A size.' });
        const other = 'An [other](/plain) picture: ![Mulch](asset:garden/mulch)';
        await site.write(id, `![Size](asset:sizes/${id})\n\n${other}`, `image: asset:sizes/${id}\n`);
      }
      await publish(site, pages);
      const cells = await column(site, 'live', 'image.srcset');
      const urls = await column(site, 'live', 'image.src');
      const entries = await site.entries('live');
      for (const [width, expected] of Object.entries(sizes)) {
        const id = `w${width}`;
        const candidates = candidatesOf(cells[`/${id}`]);
        assert.deepEqual(widthsOf(cells[`/${id}`]), expected, id);
        assert.deepEqual(entries[id].metadata.image_srcset, candidates, 'what the entry records');
        assert.equal(candidates.at(-1).url, urls[`/${id}`], 'image.src is the largest');
        const files = candidates.map(({ url }) => url.slice(1));
        assert.ok(files.every((file) => entries[id].media.includes(file)));
        assert.ok(entries[id].media.length > files.length, 'the page has files of another picture');
        const body = await site.body(entries[id], '');
        assert.ok(body.includes(` srcset="${cells[`/${id}`]}" `), body);
      }
    });
  },
);

test('a GIF has its one size; a page without a picture has none, and its entry nothing new', T, async () => {
  await withSite({}, async (site) => {
    const gif = await sharp({ create: { width: 900, height: 2, channels: 3, background: COLOURS.blue } })
      .gif()
      .toBuffer();
    await writeFile(site.workspace.file('content/images/moving.gif'), gif);
    await site.write('photo', 'Text of the photo.', 'image: ./images/moving.gif\n');
    await publish(site, ['photo', 'plain']);
    const cells = await column(site, 'live', 'image.srcset');
    assert.match(cells['/photo'], /^\/media\/[0-9a-f]{64}\.gif 900w$/);
    assert.equal(cells['/plain'], '');
    const { plain } = await site.entries('live');
    const { title, description, components, authoring, ...more } = plain.metadata;
    assert.deepEqual([title, description, components, authoring], ['plain', null, [], null]);
    assert.deepEqual(more, {}, 'so its digest is what it was');
  });
});

test('a picture chosen by `pageImage: first` has its sizes too', T, async () => {
  const code = { ...CODE, 'site.yaml': 'version: 1\npageImage: first\n' };
  await withSite({ code }, async (site) => {
    await coverOf(site, 700);
    await site.write('plain', '![Mulch](asset:garden/mulch)');
    await publish(site, ['cover', 'plain']);
    const cells = await column(site, 'live', 'image.srcset');
    assert.deepEqual(widthsOf(cells['/plain']), [480, 700]);
    assert.equal(cells['/plain'], cells['/cover'], 'the same picture, chosen and named');
  });
});

/** Serves a channel of the site while `run` works; `run` gets a function that fetches an address of it. */
async function served(site, channel, run) {
  const server = await startOrigin({ store: site.store, site: 'test', port: 0, log() {}, channel });
  const host = `http://127.0.0.1:${server.address().port}`;
  try {
    await run((address) => fetch(new URL(address, `${host}${TARGET}`)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** Fetches every candidate and checks that it is a picture of its width. */
async function assertServed(get, candidates) {
  for (const { url, width } of candidates) {
    const response = await get(url);
    assert.equal(response.status, 200, url);
    const shown = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
    assert.equal(shown.width, width, url);
  }
}

test(
  'live has every size under the asset prefix, a preview at the root of its host, and both serve them',
  T,
  async () => {
    await withSite({ code: WITH_PREFIX }, async (site) => {
      await coverOf(site, 1000);
      await previewed(site);
      await publish(site, ['cover']);
      const entry = (await site.entries('live')).cover;
      assert.deepEqual((await site.entries('preview')).cover.metadata, entry.metadata, 'one entry for both channels');
      const stored = entry.metadata.image_srcset;
      assert.ok(stored.every(({ url }) => MEDIA_URL.test(url)));
      const prefixed = stored.map(({ url, width }) => ({ url: PREFIX + url, width }));
      for (const [channel, expected] of Object.entries({ live: prefixed, preview: stored })) {
        const cell = (await column(site, channel, 'image.srcset'))['/cover'];
        assert.deepEqual(candidatesOf(cell), expected, channel);
        await served(site, channel, (get) => assertServed(get, candidatesOf(cell)));
      }
    });
  },
);

test('a CDN resizes: live names it for every size, a preview has the one stored file', T, async () => {
  await withSite({ code: WITH_PREFIX, options: { imageResize: cdnAt(CDN) } }, async (site) => {
    await coverOf(site, 1000);
    await previewed(site);
    await publish(site, ['cover']);
    const { metadata, media } = (await site.entries('live')).cover;
    const { image } = metadata;
    assert.deepEqual(media, [image.slice(1)], 'one stored file');
    assert.deepEqual((await site.entries('preview')).cover.metadata, metadata, 'one entry for both channels');

    const live = (await column(site, 'live', 'image.srcset'))['/cover'];
    const expected = [480, 960, 1000].map((width) => ({ url: cdnImageUrl(CDN, width, image), width }));
    assert.ok(expected[0].url.includes(','), 'a comma in the address does not end a candidate');
    assert.deepEqual(candidatesOf(live), expected, 'the CDN has its own address: no asset prefix');
    assert.equal((await column(site, 'live', 'image.src'))['/cover'], PREFIX + image);

    const preview = (await column(site, 'preview', 'image.srcset'))['/cover'];
    assert.equal(preview, `${image} 1000w`);
    await served(site, 'preview', (get) => assertServed(get, candidatesOf(preview)));
  });
});

/** The index cell of a page whose entry has this metadata, without a publisher. */
function cellOf(metadata, pictures, media = []) {
  const { config } = parseQueryConfig(Buffer.from(SRCSET));
  const base = { title: 'Cover', description: null, components: [] };
  const entries = { '/cover': { page_id: 'cover', metadata: { ...base, ...metadata }, media } };
  const [index] = buildIndexes(entries, { config, shellLang: 'en', pictures }).indexes;
  const { extractor, rows } = JSON.parse(index.bytes.toString('utf8'));
  assert.equal(extractor, 2);
  return rows[0][3];
}

test('an entry compiled before the sizes were recorded has none, whatever files it lists', () => {
  const image = `/media/${'a'.repeat(64)}.jpg`;
  const media = ['a', 'b', 'c'].map((letter) => `media/${letter.repeat(64)}.jpg`);
  for (const channel of ['live', 'preview']) {
    const pictures = { channel, assetPrefix: PREFIX };
    assert.equal(cellOf({ image }, pictures, media), '', channel);
    assert.equal(cellOf({ image, image_cdn: CDN }, pictures, media), '', `${channel}, with a CDN`);
  }
});

test('a cell of 1,000 characters is built; one more is refused with the index, the property and the page', () => {
  // Outside the BMP, so that a character is not a code unit.
  const sizesOf = (length) => {
    const first = 'https://media.example.test/a 480w, ';
    const last = ' 960w';
    const url = '\u{1F33F}'.repeat(length - first.length - last.length);
    return [
      { width: 480, url: 'https://media.example.test/a' },
      { width: 960, url },
    ];
  };
  const image = '/media/a.jpg';
  assert.equal([...cellOf({ image, image_srcset: sizesOf(1000) })].length, 1000);
  assert.throws(
    () => cellOf({ image, image_srcset: sizesOf(1001) }),
    (error) =>
      error.code === 'PUBLISH_INDEX_LIMIT' &&
      /"pages" \(\/pages\.json\) has a image\.srcset value of 1001 characters on page "cover" \(\/cover\);/.test(
        error.message,
      ),
  );
});

test('a CDN with a very long name: the publication is refused and live is unchanged', T, async () => {
  const label = 'm'.repeat(60);
  const imageResize = cdnAt(`https://${[label, label, label, 'example.test'].join('.')}`);
  await withSite({ options: { imageResize } }, async (site) => {
    await coverOf(site, 1601);
    const before = await releaseAt(site, 'live');
    const refused = await site.publisher.publish({ ...by, pages: ['cover'] });
    assert.equal(codeOf(refused), 'PUBLISH_INDEX_LIMIT', JSON.stringify(refused));
    const { message } = operationResult(refused, { scrub: scrubberFor({ words: [] }), live: true });
    assert.match(message, /"pages" .* has a image\.srcset value of \d+ characters on page "cover" \(<path>\);/);
    assert.equal((await releaseAt(site, 'live')).id, before.id);
  });
});

test('a release that fits without the sizes and not with them is refused', T, async () => {
  await withSite({}, async (site) => {
    await publish(site, ['cover', 'photo', 'plain']);
    const { id, sr } = await releaseAt(site, 'live');
    const record = await site.json(`content-releases/${sr.content_release}.json`);
    for (const { metadata } of Object.values(record.entries)) delete metadata.image_srcset;
    const maxRecordBytes = Buffer.byteLength(JSON.stringify(record));
    const siteRelease = await site.store.get(`site-releases/${id}.json`);
    assert.ok(siteRelease.body.length < maxRecordBytes, 'the content release is the larger one');
    await site.reopen({ maxRecordBytes });
    await site.write('cover', 'Text of the cover, edited.', COVER);
    const refused = await site.publisher.publish({ ...by, pages: ['cover'] });
    assert.equal(codeOf(refused), 'RELEASE_RECORD_TOO_LARGE', JSON.stringify(refused));
    assert.equal((await releaseAt(site, 'live')).id, id);
  });
});

test('a page reviewed before the sizes were recorded is refused for that, not for a changed source', () => {
  const image = `/media/${'a'.repeat(64)}.jpg`;
  const entryOf = (metadata, source = '1') => ({
    page_id: 'cover',
    body: `sha256:${'0'.repeat(64)}`,
    metadata: { title: 'Cover', description: null, components: [], ...metadata },
    media: [image.slice(1)],
    source_digest: `sha256:${source.repeat(64)}`,
  });
  const publish = (entry) => {
    const cr = { html_contract: 2, entries: { '/cover': entryOf({ image }) } };
    const reviewed = { cr, pendingCode: null, preparedPages: ['cover'] };
    comparePrepared([{ path: '/cover', entry, htmlContract: 2 }], reviewed, { preview: 'sr_1' });
  };
  const sizes = { image, image_srcset: [{ width: 40, url: image }] };
  const refused = (message) => ({ code: 'PUBLISH_PREVIEW_CHANGED', message });
  assert.throws(() => publish(entryOf(sizes)), refused(/earlier version of Foliwake.*Its source did not change/));
  assert.throws(() => publish(entryOf(sizes, '2')), refused(/its source changed after the preview was prepared/));
  assert.doesNotThrow(() => publish(entryOf({ image })));
});

test('a replaced catalogue picture: its sizes are first in a new preview, then live', T, async () => {
  await withSite({}, async (site) => {
    await coverOf(site, 700);
    await publish(site, ['cover']);
    const first = (await column(site, 'live', 'image.srcset'))['/cover'];
    assert.deepEqual(widthsOf(first), [480, 700]);
    await coverOf(site, 1100, COLOURS.blue);
    const preview = await previewed(site);
    const second = (await column(site, 'preview', 'image.srcset'))['/cover'];
    assert.deepEqual(widthsOf(second), [480, 1100], 'the 960 px encode ties with the 1100 px one');
    assert.equal((await column(site, 'live', 'image.srcset'))['/cover'], first, 'live is as it was');
    await publish(site, ['cover'], { expect: { preview } });
    assert.equal((await column(site, 'live', 'image.srcset'))['/cover'], second);
  });
});

test('only the sizes change: their index is purged; a full rollback brings the old ones back', T, async () => {
  const scopes = [];
  const beforeCas = async ({ invalidation }) => void scopes.push(invalidation.urls);
  const imageResize = cdnAt(CDN);
  await withSite({ hooks: { beforeCas }, options: { imageResize } }, async (site) => {
    await publish(site, ['cover']);
    const target = await releaseAt(site, 'live');
    const { cover: before } = await site.entries('live');
    const first = (await column(site, 'live', 'image.srcset'))['/cover'];

    await site.reopen({ imageResize: cdnAt('https://images.example.test') });
    await publish(site, ['cover']);
    const { cover: after } = await site.entries('live');
    assert.deepEqual([after.metadata.image, after.body], [before.metadata.image, before.body]);
    const second = (await column(site, 'live', 'image.srcset'))['/cover'];
    assert.equal(second, first.replaceAll(CDN, 'https://images.example.test'));
    assert.deepEqual(scopes.at(-1), ['/cover', TARGET], `${TITLES} is not purged`);

    done(await site.publisher.rollback({ ...by, to: target.id }));
    assert.deepEqual((await releaseAt(site, 'live')).sr.indexes, target.sr.indexes);
    assert.equal((await column(site, 'live', 'image.srcset'))['/cover'], first);
    assert.ok(scopes.at(-1).includes(TARGET));
  });
});

test('an index without the property is as it was: the sizes in the entries change no other cell', T, async () => {
  await withSite({ code: { 'query.yaml': queryOf(['title', 'image.src']) } }, async (site) => {
    await publish(site, ['cover']);
    const { image } = (await site.entries('live')).cover.metadata;
    assert.deepEqual(await recorded(site, 'live').then((urls) => urls['/cover']), image);
    assert.deepEqual((await indexAt(site, 'live')).rows, [['/cover', 'cover', image]]);
    await releasedCode(site, CODE);
    const { extractor, columns } = await indexAt(site, 'live');
    assert.deepEqual([extractor, columns], [2, ['path', 'title', 'image.src', 'image.srcset']]);
    assert.equal((await column(site, 'live', 'image.srcset'))['/cover'], `${image} 40w`, 'no new publication');
  });
});
