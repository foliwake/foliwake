// Image rendering: srcset/sizes/width/height, the
// CONTENT_IMAGE_TOO_LARGE / CONTENT_IMAGE_DECODE diagnostics, and the
// `images` list of page inputs (also for pages that are not rendered).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import sharp from 'sharp';

import { buildSite } from '../../dist/content/index.js';
import { createLocalMediaProvider } from '../../dist/media/index.js';
import { page } from './helpers.js';

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

const solid = (width, height) =>
  sharp({ create: { width, height, channels: 3, background: { r: 10, g: 120, b: 200 } } });

async function site(files) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-img-variants-'));
  temps.push(cwd);
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(cwd, 'content', name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
  }
  return cwd;
}

const heroPage = (src) => `---
id: home
path: /
title: Home
---

# Home

\`\`\`component
name: hero
title: Hi
image:
  src: ${src}
  alt: Picture
\`\`\`
`;

const markdownPage = (src) => `---
id: md
path: /md
title: Md
---

# Md

![A picture](${src})
`;

test('hero and Markdown images: fixed attribute order, src = largest, oriented width/height', async () => {
  const cwd = await site({
    'index.md': heroPage('./img/wide.jpg'),
    'md.md': markdownPage('./img/rotated.jpg'),
    'img/wide.jpg': await solid(2000, 800).jpeg().toBuffer(),
    'img/rotated.jpg': await solid(300, 100).withMetadata({ orientation: 8 }).jpeg().toBuffer(),
  });
  const built = await buildSite({ cwd });
  assert.deepEqual(built.diagnostics, []);
  const home = page(built, 'index.md');
  assert.ok(
    home.body.includes(
      '<img data-field="image" src="/media/img/wide.jpg?w=2000" srcset="/media/img/wide.jpg?w=480 480w, ' +
        '/media/img/wide.jpg?w=960 960w, /media/img/wide.jpg?w=1600 1600w, /media/img/wide.jpg?w=2000 2000w" ' +
        'sizes="(max-width: 68rem) 100vw, 68rem" width="2000" height="800" alt="Picture" fetchpriority="high">',
    ),
    home.body,
  );
  assert.deepEqual(
    home.media.map((m) => [m.source, m.width]),
    [
      ['img/wide.jpg', 480],
      ['img/wide.jpg', 960],
      ['img/wide.jpg', 1600],
      ['img/wide.jpg', 2000],
    ],
  );
  assert.deepEqual(home.images, ['img/wide.jpg']);
  const md = page(built, 'md.md');
  assert.ok(
    md.body.includes(
      '<img src="/media/img/rotated.jpg?w=100" srcset="/media/img/rotated.jpg?w=100 100w" ' +
        'sizes="(max-width: 68rem) 100vw, 68rem" width="100" height="300" alt="A picture">',
    ),
    md.body,
  );
  // buildSite with the default local provider writes nothing to the cache.
  await assert.rejects(readdir(path.join(cwd, '.foliwake')), { code: 'ENOENT' });
});

test('CONTENT_IMAGE_DECODE and CONTENT_IMAGE_TOO_LARGE are errors at the image position', async () => {
  const cwd = await site({
    'index.md': heroPage('./img/broken.jpg'),
    'md.md': markdownPage('./img/big.png'),
    'img/broken.jpg': Buffer.from('not a jpeg'),
    'img/big.png': await solid(100, 100).png().toBuffer(),
  });
  const media = createLocalMediaProvider({
    contentRoot: path.join(cwd, 'content'),
    cacheDir: path.join(cwd, 'cache'),
    limits: { maxPixels: 100 * 100 - 1 },
  });
  const built = await buildSite({ cwd, media });
  const hero = page(built, 'index.md');
  assert.equal(hero.body, null);
  assert.deepEqual(
    hero.diagnostics.map((d) => [d.line, d.column, d.code, d.severity, d.component, d.field]),
    [[13, 8, 'CONTENT_IMAGE_DECODE', 'error', 'hero', 'image.src']],
  );
  assert.ok(hero.diagnostics[0].fix);
  assert.deepEqual(hero.media, []);
  assert.deepEqual(hero.images, ['img/broken.jpg'], 'still a page input');
  const md = page(built, 'md.md');
  assert.equal(md.body, null);
  assert.deepEqual(
    md.diagnostics.map((d) => [d.line, d.column, d.code, d.severity]),
    [[9, 1, 'CONTENT_IMAGE_TOO_LARGE', 'error']],
  );
});

test('GIF renders as one original-size variant', async () => {
  const cwd = await site({ 'md.md': markdownPage('a.gif'), 'a.gif': await solid(1800, 90).gif().toBuffer() });
  const md = page(await buildSite({ cwd }), 'md.md');
  assert.ok(
    md.body.includes(
      '<img src="/media/a.gif?w=1800" srcset="/media/a.gif?w=1800 1800w" sizes="(max-width: 68rem) 100vw, ' +
        '68rem" width="1800" height="90" alt="A picture">',
    ),
    md.body,
  );
});

test('images lists referenced local images for unrendered pages without reading them', async () => {
  const cwd = await site({
    'index.md': heroPage('./img/hero.jpg'),
    'md.md':
      `---\nid: md\npath: /md\ntitle: Md\n---\n\n# Md\n\n` +
      `![a](./img/z.png) ![b][ref] ![c](https://example.com/x.png) ` +
      `![d](../outside.jpg) ![e](./img/z.png) ![f](x.svg)\n\n[ref]: img/a.webp\n`,
    // No image files exist: nothing is read for unrendered pages.
  });
  const unrendered = await buildSite({ cwd, renderPages: () => false });
  assert.deepEqual(page(unrendered, 'index.md').images, ['img/hero.jpg']);
  assert.deepEqual(page(unrendered, 'md.md').images, ['img/a.webp', 'img/z.png']);
  assert.deepEqual(unrendered.diagnostics, []);
  const rendered = await buildSite({ cwd });
  assert.deepEqual(page(rendered, 'md.md').images, [], 'rendered: only images that resolve to files');
  assert.ok(page(rendered, 'md.md').diagnostics.some((d) => d.code === 'CONTENT_IMAGE_NOT_FOUND'));
});
