// Native loading hints for content images.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import sharp from 'sharp';

import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { mediaSettingProblems, resolveImageLoading } from '../../dist/media/resize.js';

const PACK = parsePack(
  JSON.stringify({
    schema: 'foliwake-blocks/1',
    blocks: { card: { label: { en: 'Card' }, fields: [{ name: 'title', type: 'heading', level: 3 }] } },
  }),
).pack;

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function picture(cwd, name, width, height) {
  const create = { width, height, channels: 3, background: { r: 1, g: 2, b: 3 } };
  await writeFile(path.join(cwd, 'content', name), await sharp({ create }).png().toBuffer());
}

async function render(body, { front = 'authoring: blocks-v3\n', ...options } = {}) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-img-loading-'));
  temps.push(cwd);
  await mkdir(path.join(cwd, 'content'), { recursive: true });
  await picture(cwd, 'a.png', 480, 180);
  await picture(cwd, 'icon.png', 40, 20);
  await picture(cwd, 'narrow.png', 479, 300);
  await picture(cwd, 'short.png', 800, 179);
  await writeFile(path.join(cwd, 'content', 'p.md'), `---\nid: p\npath: /p\ntitle: P\n${front}---\n${body}\n`);
  const built = await buildSite({ cwd, siteBlocks: { pack: PACK }, ...options });
  assert.deepEqual(
    built.diagnostics.filter((d) => d.severity === 'error'),
    [],
  );
  return built.pages[0].body;
}

// The loading attributes of each <img>, in document order ('' when it has none).
const loadingOf = (html) =>
  [...html.matchAll(/<img [^>]*?alt="([^"]*)"([^>]*)>/g)].map((m) => `${m[1]}:${m[2].trim()}`);

const SECTIONED = [
  '# Slides\n\n![one](a.png)\n\n![two](a.png)',
  '## Second\n\n![three](a.png)',
  '## Third\n\n![four](a.png)',
].join('\n\n---\n\n');

test('sections: the first section stays eager, the first image gets fetchpriority, the rest are lazy', async () => {
  const body = await render(SECTIONED);
  assert.deepEqual(loadingOf(body), [
    'one:fetchpriority="high"',
    'two:',
    'three:loading="lazy" decoding="async"',
    'four:loading="lazy" decoding="async"',
  ]);
  // The earlier attribute order is unchanged; the loading attributes follow alt.
  assert.match(
    body,
    /<img src="[^"]+" srcset="[^"]+" sizes="[^"]+" width="480" height="180" alt="one" fetchpriority="high">/,
  );
});

test('sections: a text opening lets the first substantial picture in section two load early', async () => {
  const body = await render('# Intro\n\nText.\n\n---\n\n![one](a.png)\n\n![two](a.png)');
  assert.deepEqual(loadingOf(body), ['one:fetchpriority="high"', 'two:loading="lazy" decoding="async"']);
});

test('a text opening followed only by small pictures leaves both lazy', async () => {
  const body = await render('# Intro\n\nText.\n\n---\n\n![one](icon.png)\n\n![two](icon.png)');
  assert.deepEqual(loadingOf(body), ['one:loading="lazy" decoding="async"', 'two:loading="lazy" decoding="async"']);
});

test('a large placeholder cannot claim priority', async () => {
  const url = '/media/placeholder.png';
  const assets = {
    resolve: async () => ({ kind: 'unchecked', note: { message: 'Not checked.', fix: 'Sign in.' } }),
    describe: async () => ({ ok: true, width: 800, height: 400, src: url, srcset: [{ width: 800, url }] }),
  };
  const body = await render('# Intro\n\n![draft](asset:draft) ![lead](a.png)', { assets });
  assert.deepEqual(loadingOf(body), ['draft:', 'lead:fetchpriority="high"']);
});

test('a decorative use and pictures below either threshold give way to the first eligible use', async () => {
  const opening = '# Intro\n\n![ ](a.png) ![icon](narrow.png) ![strip](short.png)';
  const body = await render(opening + '\n\n---\n\n![lead](a.png) ![next](a.png)');
  assert.deepEqual(loadingOf(body), [
    ':',
    'icon:',
    'strip:',
    'lead:fetchpriority="high"',
    'next:loading="lazy" decoding="async"',
  ]);
});

test('a picture in section three cannot claim priority', async () => {
  const body = await render('# Intro\n\n---\n\n![icon](narrow.png)\n\n---\n\n![lead](a.png)');
  assert.deepEqual(loadingOf(body), ['icon:loading="lazy" decoding="async"', 'lead:loading="lazy" decoding="async"']);
});

test('without sections, keep the first image eager and find the lead picture in reading order', async () => {
  const body = await render('# Plain\n\n![icon](narrow.png) ![ ](a.png) ![lead](a.png) ![next](a.png)', { front: '' });
  assert.deepEqual(loadingOf(body), [
    'icon:',
    ':loading="lazy" decoding="async"',
    'lead:fetchpriority="high"',
    'next:loading="lazy" decoding="async"',
  ]);
});

test('a page without sections keeps only its first image eager when it qualifies', async () => {
  const body = await render('# Plain\n\n![one](a.png)\n\nText.\n\n![two](a.png)\n\n***\n\n![three](a.png)', {
    front: '',
  });
  assert.doesNotMatch(body, /data-section/);
  assert.deepEqual(loadingOf(body), [
    'one:fetchpriority="high"',
    'two:loading="lazy" decoding="async"',
    'three:loading="lazy" decoding="async"',
  ]);
});

test('`eager` renders no loading attribute; `lazy` is the default and is deterministic', async () => {
  const eager = await render(SECTIONED, { imageLoading: 'eager' });
  assert.deepEqual(loadingOf(eager), ['one:', 'two:', 'three:', 'four:']);
  assert.doesNotMatch(eager, /loading=|decoding=|fetchpriority=/);
  const lazy = await render(SECTIONED, { imageLoading: 'lazy' });
  assert.equal(lazy, await render(SECTIONED));
  assert.equal(lazy, await render(SECTIONED));
});

test('site setting media.loading: lazy or eager, default lazy', () => {
  assert.deepEqual(mediaSettingProblems({ loading: 'lazy' }), []);
  assert.deepEqual(mediaSettingProblems({ loading: 'eager', resize: 'engine' }), []);
  assert.deepEqual(mediaSettingProblems({ loading: 'auto' }), ['"media.loading" must be "lazy" or "eager"']);
  assert.equal(resolveImageLoading(undefined), 'lazy');
  assert.equal(resolveImageLoading({ resize: 'engine' }), 'lazy');
  assert.equal(resolveImageLoading({ loading: 'eager' }), 'eager');
});
