// Site head settings (site.yaml `head`: icon, appleTouchIcon, themeColor, siteName, image): the rules of the file,
// the shell record, the tags composeReleasePage writes with and without a public address, the ETag marker, the
// file /favicon.ico names, and the same tags in `foliwake dev` (renderPageShell).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HTML_CONTRACT } from '@foliwake/release-formats/constants';
import { socialTags } from '@foliwake/release-formats/head-tags';
import { composeReleasePage, headValidator } from '@foliwake/release-formats/release-page';
import { parseSiteConfig } from '@foliwake/release-formats/site-config';
import { faviconFile } from '@foliwake/release-formats/site-head';
import { shellRecord } from '../../dist/publish/code.js';
import { renderPageShell } from '../../dist/server/html.js';

const parse = (text) => parseSiteConfig(Buffer.from(`version: 1\nhead:\n${text}`));
const HEAD = {
  icon: 'styles/icons/favicon.svg',
  appleTouchIcon: 'styles/icons/touch.png',
  themeColor: '#1f6feb',
  siteName: 'Example & Co',
  image: 'styles/social.jpg',
};
const HEAD_YAML = [
  '  icon: styles/icons/favicon.svg',
  '  appleTouchIcon: styles/icons/touch.png',
  '  themeColor: "#1f6feb"',
  '  siteName: Example & Co',
  '  image: styles/social.jpg',
  '',
].join('\n');

function entryWith(metadata = {}) {
  const base = { title: 'Pricing', description: 'What it costs', components: [] };
  return { page_id: 'p1', body: 'sha256:x', metadata: { ...base, ...metadata }, media: [], source_digest: 'sha256:y' };
}

function composed(entry, shell, place = {}) {
  const body = Buffer.from('<h1>T</h1>');
  return composeReleasePage({
    entry,
    codeBase: '/code/cd_x/',
    shell,
    htmlContract: HTML_CONTRACT,
    body,
    env: 'live',
    ...place,
  });
}

const headLines = (html) =>
  html.split('\n').filter((line) => /rel="(icon|apple-touch-icon)"|theme-color|og:|twitter:/.test(line));

test('site.yaml head settings: the keys as written; none keeps head.fields alone', () => {
  assert.deepEqual(parse(HEAD_YAML).config.head, HEAD);
  assert.deepEqual(parse('  fields: [topic]\n').config, { ...parse('  fields: [topic]\n').config, head: null });
  const schemes = parse('  themeColor: { light: "#fff", dark: "#0d1117" }\n').config.head;
  assert.deepEqual(schemes, { themeColor: { light: '#fff', dark: '#0d1117' } });
  assert.deepEqual(parse('  icon: styles/favicon.png\n').config.head, { icon: 'styles/favicon.png' });
});

test('site.yaml head settings: every problem is reported, and the file is refused', () => {
  for (const [text, expected] of [
    ['  icon: /styles/favicon.svg\n', /head\.icon: "\/styles\/favicon\.svg" must be a file of the site code/],
    ['  icon: content/favicon.svg\n', /under components\/, scripts\/, styles\/, templates\//],
    ['  icon: styles/../site.yaml\n', /head\.icon/],
    ['  icon: styles/favicon.ico\n', /head\.icon: "styles\/favicon\.ico" must be a \.svg, \.png file/],
    ['  appleTouchIcon: styles/touch.svg\n', /head\.appleTouchIcon: .* must be a \.png file/],
    ['  image: styles/social.webp\n', /head\.image: .* must be a \.png, \.jpg, \.jpeg file/],
    ['  themeColor: blue\n', /head\.themeColor: "blue" must be a hex colour/],
    ['  themeColor: { dusk: "#000" }\n', /head\.themeColor: unknown key "dusk"; allowed: light, dark/],
    ['  themeColor: { light: red }\n', /head\.themeColor\.light: "red" must be a hex colour/],
    ['  themeColor: [a]\n', /head\.themeColor: must be a hex colour or a mapping/],
    ['  siteName: 42\n', /head\.siteName: 42 must be one line of text/],
    [`  siteName: ${'x'.repeat(101)}\n`, /head\.siteName: .* at most 100/],
    ['  favicon: styles/f.svg\n', /head: unknown key "favicon"/],
  ]) {
    const { config, problems } = parse(text);
    assert.equal(config, undefined, text);
    assert.match(problems.join('\n'), expected, text);
  }
});

test('the shell has `head` only for a site with head settings', () => {
  assert.equal('head' in shellRecord(HTML_CONTRACT), false);
  assert.deepEqual(shellRecord(HTML_CONTRACT, [], null, HEAD).head, HEAD);
});

test('without head settings or a page image the document has no new tags and no ETag marker', () => {
  const shell = shellRecord(HTML_CONTRACT);
  const html = composed(entryWith(), shell, { canonicalUrl: 'https://www.example.com/pricing' });
  assert.deepEqual(headLines(html), []);
  assert.deepEqual(headValidator(shell, entryWith()), {});
  assert.deepEqual(headValidator(shellRecord(HTML_CONTRACT, [], null, HEAD), entryWith()), { head: 'head/1' });
  assert.deepEqual(headValidator(shell, entryWith({ image: '/media/a.jpg' })), { head: 'head/1' });
});

test('live with a public address: every tag, absolute image URLs, escaped values', () => {
  const shell = shellRecord(HTML_CONTRACT, [], null, HEAD);
  const html = composed(entryWith(), shell, { canonicalUrl: 'https://www.example.com/pricing' });
  assert.deepEqual(headLines(html), [
    '<link rel="icon" href="/code/cd_x/styles/icons/favicon.svg" type="image/svg+xml">',
    '<link rel="apple-touch-icon" href="/code/cd_x/styles/icons/touch.png">',
    '<meta name="theme-color" content="#1f6feb">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="Example &amp; Co">',
    '<meta property="og:title" content="Pricing">',
    '<meta property="og:description" content="What it costs">',
    '<meta property="og:url" content="https://www.example.com/pricing">',
    '<meta property="og:image" content="https://www.example.com/code/cd_x/styles/social.jpg">',
    '<meta name="twitter:card" content="summary_large_image">',
  ]);
  assert.match(html, /<link rel="canonical" href="https:\/\/www\.example\.com\/pricing">\n<link rel="icon"/);
});

test('the page image wins: under the asset prefix, or a CDN URL as it is', () => {
  const page = { title: 'T', description: null, image: '/media/abc.jpg' };
  const place = {
    codeBase: '/news/_fw/code/cd_x/',
    assetPrefix: '/news/_fw',
    canonicalUrl: 'https://e.example/news/t',
  };
  const image = (tags) => tags.find((tag) => tag.includes('og:image'));
  assert.equal(
    image(socialTags(HEAD, page, place)),
    '<meta property="og:image" content="https://e.example/news/_fw/media/abc.jpg">',
  );
  const cdn = { ...page, image: 'https://img.example.net/cdn-cgi/image/width=1600/media/abc.jpg' };
  assert.equal(image(socialTags(HEAD, cdn, place)), `<meta property="og:image" content="${cdn.image}">`);
  assert.equal(image(socialTags({ siteName: 'S' }, { ...page, image: undefined }, place)), undefined);
  const drawn = { ...page, image: '/media/abc.svg' };
  assert.match(image(socialTags(HEAD, drawn, place)), /styles\/social\.jpg/, 'no social network shows an SVG');
  assert.equal(image(socialTags({ siteName: 'S' }, drawn, place)), undefined);
});

test('without a public address: no og:url, no og:image, a summary card', () => {
  const shell = shellRecord(HTML_CONTRACT, [], null, HEAD);
  const lines = headLines(composed(entryWith({ image: '/media/abc.jpg' }), shell));
  assert.equal(
    lines.some((line) => /og:url|og:image/.test(line)),
    false,
  );
  assert.ok(lines.includes('<meta name="twitter:card" content="summary">'));
});

test('theme colours per scheme', () => {
  const shell = shellRecord(HTML_CONTRACT, [], null, { themeColor: { dark: '#000000' } });
  assert.deepEqual(headLines(composed(entryWith(), shell)), [
    '<meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)">',
  ]);
});

test('/favicon.ico names a PNG icon, else the apple touch icon, else the SVG icon', () => {
  assert.equal(faviconFile({ icon: 'styles/a.png', appleTouchIcon: 'styles/b.png' }), 'styles/a.png');
  assert.equal(faviconFile({ icon: 'styles/a.svg', appleTouchIcon: 'styles/b.png' }), 'styles/b.png');
  assert.equal(faviconFile({ icon: 'styles/a.svg' }), 'styles/a.svg');
  assert.equal(faviconFile({ siteName: 'S' }), null);
  assert.equal(faviconFile(undefined), null);
});

test('foliwake dev writes the tags preview writes, with code at /', () => {
  const page = { title: 'Pricing', description: 'What it costs', body: '<h1>T</h1>', image: '/media/abc.jpg' };
  const local = renderPageShell({ page, htmlContract: HTML_CONTRACT, head: HEAD });
  const entry = entryWith({ image: '/media/abc.jpg' });
  const preview = composeReleasePage({
    entry,
    codeBase: '/',
    shell: shellRecord(HTML_CONTRACT, [], null, HEAD),
    htmlContract: HTML_CONTRACT,
    body: Buffer.from(page.body),
    env: 'preview',
  });
  const trimmed = (html) => headLines(html).map((line) => line.trim());
  assert.deepEqual(trimmed(local), trimmed(preview));
  assert.ok(trimmed(local).length > 0);
  const plain = renderPageShell({ page: { ...page, image: undefined }, htmlContract: HTML_CONTRACT });
  assert.deepEqual(headLines(plain), []);
});
