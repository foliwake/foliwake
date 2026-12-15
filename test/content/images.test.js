// F10 image paths, localMediaUrl and resolveMediaFile (§5.2).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { localMediaUrl, resolveMediaFile } from '../../dist/content/index.js';
import { build, fixtureCwd, page } from './helpers.js';

const CONTENT = path.join(fixtureCwd('f10'), 'content');
const LINK = path.join(CONTENT, 'images', 'link.jpg');
let createdLink = false;

before(async () => {
  try {
    await lstat(LINK);
  } catch {
    // A symlink to a real JPEG outside the content root, made at test time.
    await symlink('../../outside/key.jpg', LINK);
    createdLink = true;
  }
});

after(async () => {
  if (createdLink) await rm(LINK, { force: true });
});

const HERO_ROWS = {
  'absolute.md': 'CONTENT_IMAGE_PATH',
  'remote.md': 'CONTENT_IMAGE_PATH',
  'query.md': 'CONTENT_IMAGE_PATH',
  'parent.md': 'CONTENT_IMAGE_OUTSIDE_ROOT',
  'symlink.md': 'CONTENT_IMAGE_OUTSIDE_ROOT',
  'missing.md': 'CONTENT_IMAGE_NOT_FOUND',
  'directory.md': 'CONTENT_IMAGE_NOT_FOUND',
  'case.md': 'CONTENT_IMAGE_NOT_FOUND',
  'svg.md': 'CONTENT_IMAGE_TYPE',
  'data.md': 'CONTENT_IMAGE_PATH',
  'number.md': 'COMPONENT_FIELD_TYPE',
};

test('F10 hero image.src rows: code at the src value (16:8), field image.src', async () => {
  const site = await build('f10');
  for (const [source, code] of Object.entries(HERO_ROWS)) {
    const p = page(site, source);
    assert.equal(p.body, null, source);
    assert.deepEqual(
      p.diagnostics.map((d) => [d.line, d.column, d.code, d.component, d.field]),
      [[16, 8, code, 'hero', 'image.src']],
      source,
    );
  }
  assert.match(page(site, 'absolute.md').diagnostics[0].fix, /`\.\/images\/road\.jpg`/);
});

// Fixture image: 960×400 JPEG → local variants 480 and 960.
const ROAD_MEDIA = [
  { source: 'images/road.jpg', url: '/media/images/road.jpg?w=480', width: 480 },
  { source: 'images/road.jpg', url: '/media/images/road.jpg?w=960', width: 960 },
];
const ROAD_ATTRS =
  'src="/media/images/road.jpg?w=960" srcset="/media/images/road.jpg?w=480 480w, /media/images/road.jpg?w=960 960w" sizes="(max-width: 68rem) 100vw, 68rem" width="960" height="400"';

test('F10 `images/road.jpg` without ./ is valid and maps to /media/images/road.jpg variants', async () => {
  const p = page(await build('f10'), 'valid-no-dot.md');
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(p.media, ROAD_MEDIA);
  assert.ok(p.body.includes(`<img data-field="image" ${ROAD_ATTRS} alt="A road through the countryside" fetchpriority="high">`), p.body);
});

test('F10 Markdown images follow the same rules', async () => {
  const site = await build('f10');
  const at = (source) => page(site, source).diagnostics.map((d) => `${d.line}:${d.column} ${d.code}`);
  assert.deepEqual(at('md-valid.md'), []);
  assert.deepEqual(at('md-reference.md'), []);
  assert.deepEqual(at('md-absolute.md'), ['9:1 CONTENT_IMAGE_PATH']);
  assert.deepEqual(at('md-outside.md'), ['9:1 CONTENT_IMAGE_OUTSIDE_ROOT']);
  assert.deepEqual(at('md-svg.md'), ['9:1 CONTENT_IMAGE_TYPE']);
  assert.ok(page(site, 'md-valid.md').body.includes(`<img ${ROAD_ATTRS} alt="A road" fetchpriority="high">`));
  assert.ok(page(site, 'md-reference.md').body.includes(`<img ${ROAD_ATTRS} alt="A road" fetchpriority="high">`));
  // Relative to the source file's directory.
  const deep = page(site, 'nested/deep.md');
  assert.deepEqual(deep.diagnostics, []);
  assert.deepEqual(deep.media, ROAD_MEDIA);
});

test('Markdown image with empty alt → CONTENT_IMAGE_ALT_MISSING warning, rendered with alt=""', async () => {
  const p = page(await build('f10'), 'md-alt-missing.md');
  assert.deepEqual(p.diagnostics.map((d) => [d.code, d.severity]), [['CONTENT_IMAGE_ALT_MISSING', 'warning']]);
  assert.ok(p.body.includes(`<img ${ROAD_ATTRS} alt="" fetchpriority="high">`));
});

test('Markdown image titles are not emitted (only the variant attributes and alt)', async () => {
  const p = page(await build('f10'), 'md-valid.md');
  assert.doesNotMatch(p.body, /title=/);
});

test('localMediaUrl percent-encodes each segment', () => {
  assert.equal(localMediaUrl('images/road.jpg'), '/media/images/road.jpg');
  assert.equal(localMediaUrl('my images/a b#?.jpg'), '/media/my%20images/a%20b%23%3F.jpg');
  assert.equal(localMediaUrl('ü/ß.png'), '/media/%C3%BC/%C3%9F.png');
});

test('resolveMediaFile serves only confined, exact-case, regular image files', async () => {
  const ok = await resolveMediaFile({ contentRoot: CONTENT, relativePath: 'images/road.jpg' });
  assert.equal(ok.ok, true);
  assert.equal(ok.contentType, 'image/jpeg');
  assert.ok(path.isAbsolute(ok.absolutePath));
  assert.ok(ok.absolutePath.endsWith(path.join('images', 'road.jpg')));

  const cases = {
    '': 'CONTENT_IMAGE_PATH',
    '/images/road.jpg': 'CONTENT_IMAGE_PATH',
    'images//road.jpg': 'CONTENT_IMAGE_PATH',
    'images/../images/road.jpg': 'CONTENT_IMAGE_PATH',
    '../outside/key.jpg': 'CONTENT_IMAGE_PATH',
    './images/road.jpg': 'CONTENT_IMAGE_PATH',
    'images\\road.jpg': 'CONTENT_IMAGE_PATH',
    'images/road.jpg\u0000': 'CONTENT_IMAGE_PATH',
    'images/ro\u0085ad.jpg': 'CONTENT_IMAGE_PATH',
    '.hidden/road.jpg': 'CONTENT_IMAGE_PATH',
    'images/.road.jpg': 'CONTENT_IMAGE_PATH',
    'images/link.jpg': 'CONTENT_IMAGE_OUTSIDE_ROOT',
    'images/Road.JPG': 'CONTENT_IMAGE_NOT_FOUND',
    'images/missing.jpg': 'CONTENT_IMAGE_NOT_FOUND',
    'images': 'CONTENT_IMAGE_NOT_FOUND',
    'images/road.svg': 'CONTENT_IMAGE_TYPE',
    'absolute.md': 'CONTENT_IMAGE_TYPE',
  };
  for (const [relativePath, code] of Object.entries(cases)) {
    assert.deepEqual(await resolveMediaFile({ contentRoot: CONTENT, relativePath }), { ok: false, code }, JSON.stringify(relativePath));
  }
});
