// The `embed` component (content-components.md §4.9; file-layer-v1.md §14 "E"): a video on a listed service
// (YouTube, Vimeo), written as an address. The engine builds the player address itself (youtube-nocookie.com,
// Vimeo `dnt=1`), renders a link that loads nothing from the service, and records the player origin on the page.
// An address of another service is a page problem with a fix.
import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EMBED_PROVIDERS,
  EMBED_SRC_PATTERN,
  isEmbedFrameOrigin,
  parseEmbedUrl,
  startSeconds,
} from '@foliwake/release-formats/embeds';
import { buildSite } from '../../dist/content/index.js';
import { OPTIONAL_COMPONENT_SCHEMAS } from '../../dist/content/schemas.js';
import { sanitizeHast, serializeHast } from '../../dist/content/render.js';
import { checkUsedComponents } from '../../dist/content/descriptor-check.js';
import { assertComponentsDeclared } from '../../dist/publish/code.js';
import { dom } from './helpers.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const YT = 'https://www.youtube-nocookie.com';
const VIMEO = 'https://player.vimeo.com';

/** One page with `body` after `# T`; `images`: copy content/images. Returns the page result. */
async function one(body, { images = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-embed-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    const imageDir = (root) => path.join(root, 'content', 'images');
    if (images) await cp(imageDir(REPO), imageDir(dir), { recursive: true });
    const front = ['---', 'id: p', 'path: /p', 'title: P', '---', '# T', '', body, ''].join('\n');
    await writeFile(path.join(dir, 'content', 'p.md'), front);
    const built = await buildSite({ cwd: dir });
    return built.pages[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A fence with `url`, `title` and extra lines. Body line 1 is file line 8; `url:` is on line 10. */
const fence = (url, extra = [], title = 'How to water a bed') =>
  ['```component', 'name: embed', `url: ${url}`, `title: ${title}`, ...extra, '```'].join('\n');
const errors = (p) => p.diagnostics.filter((d) => d.severity === 'error');
const where = (p) => errors(p).map((d) => `${d.code}:${d.line}:${d.column}:${d.field}`);

test('schema: embed is an optional fence component with url, title, poster and ratio', () => {
  assert.deepEqual(Object.keys(OPTIONAL_COMPONENT_SCHEMAS.embed.fields), ['url', 'title', 'poster', 'ratio']);
  assert.deepEqual(OPTIONAL_COMPONENT_SCHEMAS.embed.fields.ratio.values, ['16/9', '4/3', '1/1', '9/16']);
});

test('addresses: every YouTube form gives the youtube-nocookie player and a watch link', () => {
  const id = 'dQw4w9WgXcQ';
  for (const url of [
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?v=${id}&list=PL123&index=2`,
    `https://m.youtube.com/watch?v=${id}`,
    `http://www.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}`,
    `https://youtu.be/${id}?si=abc`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/live/${id}`,
    `https://www.youtube.com/embed/${id}`,
    `https://www.youtube-nocookie.com/embed/${id}`,
  ]) {
    const parsed = parseEmbedUrl(url);
    assert.ok(parsed.ok, url);
    assert.deepEqual(parsed.embed, {
      provider: 'youtube',
      frameOrigin: YT,
      src: `${YT}/embed/${id}?autoplay=1`,
      href: `https://www.youtube.com/watch?v=${id}`,
    });
  }
  const timed = parseEmbedUrl(`https://youtu.be/${id}?t=1m30s`);
  assert.equal(timed.ok && timed.embed.src, `${YT}/embed/${id}?autoplay=1&start=90`);
  assert.equal(timed.ok && timed.embed.href, `https://www.youtube.com/watch?v=${id}&t=90s`);
  const start = parseEmbedUrl(`https://www.youtube.com/embed/${id}?start=42`);
  assert.equal(start.ok && start.embed.src, `${YT}/embed/${id}?autoplay=1&start=42`);
});

test('addresses: Vimeo videos, private links and start times give the dnt=1 player', () => {
  const cases = [
    ['https://vimeo.com/76979871', `${VIMEO}/video/76979871?dnt=1&autoplay=1`, 'https://vimeo.com/76979871'],
    ['https://www.vimeo.com/76979871/', `${VIMEO}/video/76979871?dnt=1&autoplay=1`, 'https://vimeo.com/76979871'],
    [
      'https://vimeo.com/76979871/ABCDEF1234',
      `${VIMEO}/video/76979871?h=abcdef1234&dnt=1&autoplay=1`,
      'https://vimeo.com/76979871/abcdef1234',
    ],
    [
      'https://player.vimeo.com/video/76979871?h=abcdef1234&badge=0',
      `${VIMEO}/video/76979871?h=abcdef1234&dnt=1&autoplay=1`,
      'https://vimeo.com/76979871/abcdef1234',
    ],
    [
      'https://vimeo.com/76979871#t=1m5s',
      `${VIMEO}/video/76979871?dnt=1&autoplay=1#t=65s`,
      'https://vimeo.com/76979871#t=65s',
    ],
  ];
  for (const [url, src, href] of cases) {
    const parsed = parseEmbedUrl(url);
    assert.ok(parsed.ok, url);
    assert.deepEqual(parsed.embed, { provider: 'vimeo', frameOrigin: VIMEO, src, href }, url);
  }
});

test('addresses: other services and look-alike hosts are COMPONENT_EMBED_PROVIDER', () => {
  for (const url of [
    'https://example.com/video.mp4',
    'https://youtube.com.example.com/watch?v=dQw4w9WgXcQ',
    'https://notyoutube.com/watch?v=dQw4w9WgXcQ',
    'https://www.dailymotion.com/video/x8abc',
    'https://stream.mux.com/abc.m3u8',
  ]) {
    const parsed = parseEmbedUrl(url);
    assert.equal(parsed.ok, false, url);
    assert.equal(parsed.code, 'COMPONENT_EMBED_PROVIDER', url);
    assert.match(parsed.fix, /YouTube or Vimeo/);
  }
});

test('addresses: broken addresses, other schemes, ports and credentials are COMPONENT_EMBED_URL', () => {
  for (const url of [
    'youtube.com/watch?v=dQw4w9WgXcQ',
    'javascript:alert(1)',
    'data:text/html,x',
    'ftp://youtube.com/watch?v=dQw4w9WgXcQ',
    'https://user:pw@www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com:443/watch?v=dQw4w9WgXcQ',
    'https:youtube.com:8443/watch?v=dQw4w9WgXcQ',
    'https:///vimeo.com:443/123',
    'https://vimeo.com:8443\\123',
    'https://vimeo.com\\76979871',
    'https://www.youtube.com/embed/videoseries?list=PL123',
    'https://www.youtube.com/embed/live_stream?channel=UC123',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ"><x',
    'https://www.youtube.com/playlist?list=PL123',
    'https://www.youtube.com/@channel',
    'https://youtu.be/dQw4w9WgXcQ?t=soon',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ extra',
    'https://vimeo.com/channels/staffpicks/76979871',
    'https://vimeo.com/76979871/not-a-hash!',
    'https://vimeo.com/76979871#comments',
    'https://player.vimeo.com/video/abc',
  ]) {
    const parsed = parseEmbedUrl(url);
    assert.equal(parsed.ok, false, url);
    assert.equal(parsed.code, 'COMPONENT_EMBED_URL', url);
  }
  assert.equal(startSeconds('1h2m3s'), 3723);
  assert.equal(startSeconds('90'), 90);
  assert.equal(startSeconds(''), 0);
  assert.equal(startSeconds('9999999'), null);
});

test('player addresses: all built ones match EMBED_SRC_PATTERN; embed.js checks the same pattern', async () => {
  const built = ['https://youtu.be/dQw4w9WgXcQ?t=5', 'https://vimeo.com/1/abcdef#t=3', 'https://vimeo.com/76979871'];
  for (const url of built) {
    const parsed = parseEmbedUrl(url);
    assert.ok(parsed.ok && EMBED_SRC_PATTERN.test(parsed.embed.src), url);
  }
  const foreign = [
    'https://www.youtube.com/embed/dQw4w9WgXcQ',
    'https://player.vimeo.com/video/1?autoplay=1',
    'https://www.youtube-nocookie.com/embed/videoseries?autoplay=1',
    'https://www.youtube-nocookie.com/embed/live_stream?autoplay=1',
    'https://player.vimeo.com/video/1?dnt=1&autoplay=1&h=abcdef',
  ];
  for (const src of [...foreign, 'https://evil.example/']) {
    assert.ok(!EMBED_SRC_PATTERN.test(src), src);
  }
  const script = await readFile(path.join(REPO, 'components/embed/embed.js'), 'utf8');
  const declaration = /const PLAYER = new RegExp\(\n([\s\S]*?)\n\);/.exec(script);
  assert.ok(declaration, 'embed.js declares PLAYER as string parts');
  const parts = [...declaration[1].matchAll(/'([^']*)'/g)].map((match) => match[1]);
  const source = parts.join('').replaceAll('\\\\', '\\');
  assert.equal(new RegExp(source).source, EMBED_SRC_PATTERN.source);
});

test('frame origins: only the listed players', () => {
  assert.deepEqual(
    Object.values(EMBED_PROVIDERS).map((provider) => provider.frameOrigin),
    [YT, VIMEO],
  );
  for (const origin of [YT, VIMEO]) assert.equal(isEmbedFrameOrigin(origin), true);
  for (const origin of ['https://www.youtube.com', 'https://evil.example', '*', "'self'", null]) {
    assert.equal(isEmbedFrameOrigin(origin), false, String(origin));
  }
});

test('page: exact HTML, a link that loads nothing from the service; components and player origins', async () => {
  const embed = fence('https://youtu.be/dQw4w9WgXcQ?t=90', [], 'Watering <b>basics</b> & more');
  const p = await one(`Before.\n\n${embed}\n\nAfter.`);
  assert.deepEqual(where(p), []);
  assert.deepEqual(p.components, ['embed']);
  assert.deepEqual(p.embedOrigins, [YT]);
  assert.equal(
    p.body,
    '<h1>T</h1>\n<p>Before.</p>\n' +
      '<div data-component="embed" class="embed" data-provider="youtube" data-ratio="16/9"' +
      ' data-embed-src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&#x26;start=90">\n' +
      '<a data-field="url" href="https://www.youtube.com/watch?v=dQw4w9WgXcQ&#x26;t=90s">' +
      '<span data-field="title">Watering &#x3C;b>basics&#x3C;/b> &#x26; more</span></a>\n</div>\n<p>After.</p>',
  );
  assert.doesNotMatch(p.body, /<iframe|<script|\ssrc="https:/, 'nothing on the page loads from the service');
});

test('page: two services, poster and ratio; the poster is decorative and the title is not a heading', async () => {
  const body = [
    fence('https://vimeo.com/76979871', ['poster: ./images/road.jpg', 'ratio: 4/3']),
    '',
    fence('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
    '',
    fence('https://youtu.be/dQw4w9WgXcQ', ['ratio: 9/16']),
  ].join('\n');
  const p = await one(body, { images: true });
  assert.deepEqual(where(p), []);
  assert.deepEqual(
    p.diagnostics.map((d) => d.code),
    [],
    'no heading warnings: an embed title is not an h2',
  );
  assert.deepEqual(p.embedOrigins, [VIMEO, YT]);
  assert.deepEqual(p.images, ['images/road.jpg']);
  const roots = dom(p.body).children.filter((node) => node.tagName === 'div');
  assert.deepEqual(
    roots.map((root) => [root.properties.dataProvider, root.properties.dataRatio]),
    [
      ['vimeo', '4/3'],
      ['youtube', '16/9'],
      ['youtube', '9/16'],
    ],
  );
  const link = roots[0].children[0];
  const [poster, title] = link.children;
  assert.equal(poster.tagName, 'img');
  assert.equal(poster.properties.dataField, 'poster');
  assert.equal(poster.properties.alt, '');
  assert.match(poster.properties.src, /^\/media\//);
  assert.deepEqual(title.properties, { dataField: 'title' });
});

test('page problems: another service, a broken address, no title, an unknown ratio; at their lines', async () => {
  const other = await one(fence('https://example.com/video.mp4'));
  assert.deepEqual(where(other), ['COMPONENT_EMBED_PROVIDER:10:6:url']);
  const [problem] = errors(other);
  assert.equal(problem.component, 'embed');
  assert.match(problem.message, /^The address is not on a video service Foliwake can embed/);
  assert.match(problem.fix, /YouTube or Vimeo.*link to it in the text instead/s);
  assert.equal(other.body, null);
  assert.equal(other.embedOrigins, undefined);

  const broken = await one(fence('https://www.youtube.com/watch?v=short'));
  assert.deepEqual(where(broken), ['COMPONENT_EMBED_URL:10:6:url']);
  assert.match(errors(broken)[0].fix, /Share button/);

  const untitled = await one(['```component', 'name: embed', 'url: https://youtu.be/dQw4w9WgXcQ', '```'].join('\n'));
  assert.deepEqual(
    where(untitled).map((key) => key.split(':')[0]),
    ['COMPONENT_FIELD_MISSING'],
  );

  const ratio = await one(fence('https://youtu.be/dQw4w9WgXcQ', ['ratio: wide']));
  assert.deepEqual(where(ratio), ['COMPONENT_FIELD_VALUE:12:8:ratio']);
});

test('a page without embeds records no player origins', async () => {
  const p = await one('Just text.');
  assert.equal(p.embedOrigins, undefined);
  assert.equal('embedOrigins' in p, false);
});

test('sanitizer: a player address the engine did not build is removed (defense in depth)', async () => {
  const p = await one(fence('https://youtu.be/dQw4w9WgXcQ'));
  const tampered = dom(p.body);
  const root = tampered.children.find((node) => node.tagName === 'div');
  root.properties.dataEmbedSrc = 'https://evil.example/embed';
  root.properties.dataProvider = 'evil';
  const out = serializeHast(sanitizeHast(tampered));
  assert.doesNotMatch(out, /evil|data-embed-src|data-provider/);
  for (const reserved of ['videoseries', 'live_stream']) {
    const again = dom(p.body);
    const div = again.children.find((node) => node.tagName === 'div');
    div.properties.dataEmbedSrc = `https://www.youtube-nocookie.com/embed/${reserved}?autoplay=1`;
    assert.doesNotMatch(serializeHast(sanitizeHast(again)), /data-embed-src/, reserved);
  }
});

test('frontends: a page with an embed requires a frontend that declares embed (used ⇒ declared)', async () => {
  const p = await one(fence('https://youtu.be/dQw4w9WgXcQ'));
  const OLD = { htmlContract: 2, components: { hero: { css: true, js: false } } };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-embed-desc-'));
  try {
    await mkdir(path.join(dir, 'components'), { recursive: true });
    await writeFile(path.join(dir, 'components', 'components.json'), JSON.stringify(OLD));
    const missing = await checkUsedComponents({ cwd: dir, pages: [p] });
    assert.deepEqual(
      missing.map((d) => [d.code, d.component]),
      [['CODE_COMPONENT_NOT_DECLARED', 'embed']],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const descriptor = JSON.parse(await readFile(path.join(REPO, 'components/components.json'), 'utf8'));
  assert.deepEqual(descriptor.components.embed, { css: true, js: true }, 'the repository frontend ships embed');
});

test('poster under an image CDN: only the own-host `src`, no CDN candidate before the reader asks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-embed-cdn-'));
  try {
    await mkdir(path.join(dir, 'content', 'images'), { recursive: true });
    await writeFile(path.join(dir, 'content', 'images', 'poster.jpg'), 'not read by the stub');
    const own = `/media/${'a'.repeat(64)}.jpg`;
    const cdn = (w) => `https://img.example.com/cdn-cgi/image/width=${w},format=auto,quality=80,metadata=none${own}`;
    const described = { ok: true, width: 1600, height: 900, src: own };
    const media = {
      describe: async () => ({ ...described, srcset: [480, 1600].map((w) => ({ width: w, url: cdn(w) })) }),
    };
    const embed = fence('https://youtu.be/dQw4w9WgXcQ', ['poster: ./images/poster.jpg']);
    const text = ['---', 'id: p', 'path: /p', 'title: P', '---', '# T', '', embed, ''].join('\n');
    await writeFile(path.join(dir, 'content', 'p.md'), text);
    const [p] = (await buildSite({ cwd: dir, media })).pages;
    assert.deepEqual(where(p), []);
    assert.match(p.body, new RegExp(`<img data-field="poster" src="${own}" width="1600" height="900"`));
    assert.doesNotMatch(p.body, /img\.example\.com|srcset|sizes=/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('messages never repeat the address: no credentials or signed parameters in diagnostics', () => {
  for (const url of [
    'https://user:s3cret@www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://example.com/video?token=s3cret',
    'https://www.youtube.com/watch?v=short&token=s3cret',
    'https://vimeo.com/channels/s3cret/1',
    'not an address s3cret',
  ]) {
    const parsed = parseEmbedUrl(url);
    assert.equal(parsed.ok, false, url);
    assert.doesNotMatch(`${parsed.message} ${parsed.fix}`, /s3cret/, url);
  }
});

test('a frontend that declares embed without its script cannot play it: check and publish refuse it', async () => {
  const p = await one(fence('https://youtu.be/dQw4w9WgXcQ'));
  const descriptor = { htmlContract: 2, components: { embed: { css: true, js: false } } };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-embed-nojs-'));
  try {
    await mkdir(path.join(dir, 'components'), { recursive: true });
    await writeFile(path.join(dir, 'components', 'components.json'), JSON.stringify(descriptor));
    const [problem] = await checkUsedComponents({ cwd: dir, pages: [p] });
    assert.equal(problem.code, 'CODE_COMPONENT_NOT_DECLARED');
    assert.match(problem.message, /without "js": true/);
    assert.match(problem.fix, /"js": true/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const entries = [{ page_id: 'p', metadata: { components: ['embed'], embed_origins: [YT] } }];
  const refused = (error) => error.code === 'INCOMPATIBLE_HTML_CONTRACT' && /without "js": true/.test(error.message);
  assert.throws(() => assertComponentsDeclared(entries, descriptor, 'cd_x'), refused);
  const withScript = { ...descriptor, components: { embed: { css: true, js: true } } };
  assert.doesNotThrow(() => assertComponentsDeclared(entries, withScript, 'cd_x'));
});

test('a generated descriptor (no components.json): the fix is the block file, never components.json', async () => {
  const p = await one(fence('https://youtu.be/dQw4w9WgXcQ'));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-embed-generated-'));
  const block = async (name, file) => {
    await mkdir(path.join(dir, 'components', name), { recursive: true });
    await writeFile(path.join(dir, 'components', name, file), '.x{}\n');
  };
  try {
    await block('embed', 'embed.css');
    const [cssOnly] = await checkUsedComponents({ cwd: dir, pages: [p] });
    assert.match(cssOnly.message, /"embed" has no components\/embed\/embed\.js/);
    assert.match(cssOnly.fix, /^Add components\/embed\/embed\.js: the descriptor generated from the block folders/);
    assert.doesNotMatch(`${cssOnly.message} ${cssOnly.fix}`, /components\.json/);
    await rm(path.join(dir, 'components', 'embed'), { recursive: true });
    await block('hero', 'hero.css');
    const [missing] = await checkUsedComponents({ cwd: dir, pages: [p] });
    assert.match(missing.message, /the descriptor generated from components\/ does not declare it/);
    assert.match(missing.fix, /^Create components\/embed\/embed\.js \(and embed\.css for its look\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a site's own :::embed block keeps the plain rule: CSS only is enough where no player is used", async () => {
  const descriptor = { htmlContract: 2, components: { embed: { css: true, js: false } } };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-embed-siteblock-'));
  try {
    await mkdir(path.join(dir, 'components'), { recursive: true });
    await writeFile(path.join(dir, 'components', 'components.json'), JSON.stringify(descriptor));
    const siteBlockPage = { file: 'content/a.md', components: ['embed'] };
    assert.deepEqual(await checkUsedComponents({ cwd: dir, pages: [siteBlockPage] }), []);
    const playerPage = { file: 'content/b.md', components: ['embed'], embedOrigins: [YT] };
    const problems = await checkUsedComponents({ cwd: dir, pages: [siteBlockPage, playerPage] });
    assert.deepEqual(
      problems.map((d) => d.file),
      ['content/b.md'],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const siteBlockEntry = { page_id: 'a', metadata: { components: ['embed'] } };
  assert.doesNotThrow(() => assertComponentsDeclared([siteBlockEntry], descriptor, 'cd_x'));
});
