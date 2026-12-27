// Drawn road signs with fine lines, and a site whose pages show them, for the tests of the viewer and of where a
// picture stands. Not a test file: the tests import it.
import assert from 'node:assert/strict';

import sharp from 'sharp';

import { page } from '../catalog/asset-site.js';
import { mediaSites, newRequest } from '../core/media-site.js';

const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};

const HATCH = Array.from({ length: 30 }, (_, i) => `<path d="M${40 + i * 12} 700v60" stroke="#17201b"/>`).join('');

const svgOf = (text, colour, width, height) => `
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800" width="${width}" height="${height}">
    <rect width="1200" height="800" fill="#eef1ee"/>
    <circle cx="600" cy="370" r="280" fill="#fff" stroke="${colour}" stroke-width="56"/>
    <path d="M450 300h300M450 316h300" stroke="${colour}" stroke-width="2"/>
    <text x="600" y="440" font-family="Helvetica" font-size="130" font-weight="700" text-anchor="middle">${text}</text>
    <text x="600" y="500" font-family="Helvetica" font-size="16" text-anchor="middle">fine print, 0.25 mm</text>
    ${HATCH}
  </svg>`;

/** The bytes of a sign, 1200 by 800 as it is drawn. */
export const sign = (text, colour, width = 1200) =>
  sharp(Buffer.from(svgOf(text, colour, width, (width * 2) / 3)))
    .png()
    .toBuffer();

const ok = (done) => assert.equal(done.state, 'succeeded', JSON.stringify([done.error, done.result]));

/** What a person does on Pages: brings pages, previews and publishes them. */
export function pagesOf(core) {
  const wait = async (operation) =>
    ok(await core.operations.wait({ site: 'a', id: operation.id, until: 'commit', timeoutMs: 60_000 }));
  const releases = () => core.sites.status({ site: 'a' });
  return {
    async push(pages) {
      const files = Object.entries(pages).map(([id, body]) => ({
        path: `${id}.md`,
        data: Buffer.from(page(id, body)).toString('base64'),
      }));
      const selected = (await core.sources.list({ site: 'a' })).sources[0].selected?.snapshot ?? null;
      await wait(await core.sources.push({ site: 'a', source: 'content', files, expect: { selected } }));
    },
    async preview(pages = null) {
      const now = (await releases()).preview?.site_release ?? null;
      await wait(await core.channels.preview({ site: 'a', pages, expect: { preview: now } }));
    },
    async publish(pages) {
      const { preview } = await releases();
      await wait(await core.channels.publish({ site: 'a', pages, expect: { preview: preview.site_release } }));
    },
  };
}

/** Makes items and versions of them as an author does. */
export function catalogOf(t) {
  const { media } = t.author;
  return {
    async create(at, bytes, alt) {
      const file = await t.upload('a', bytes);
      return (await media.create({ site: 'a', request: newRequest(), path: at, file, alt })).item;
    },
    async replace(at, bytes) {
      const { id, rev } = await media.get({ site: 'a', item: at });
      const file = await t.upload('a', bytes);
      return (await media.addVersion({ site: 'a', request: newRequest(), item: `~${id}`, rev, file })).item;
    },
  };
}

export const signSite = () => mediaSites({ ids: ['a'], sources: [SOURCE] });
