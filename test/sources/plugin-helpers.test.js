// foliwake/plugin-helpers: the front-matter id substitution is byte-preserving,
// and identity/image helpers follow the engine's rules.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { frontMatterId, imageReferences, isValidPageId, substituteFrontMatterId } from '../../dist/sources/plugin-helpers.js';

const bytes = (text) => new TextEncoder().encode(text);
const text = (b) => new TextDecoder().decode(b);

test('substituteFrontMatterId replaces only the id value; every other byte is unchanged', () => {
  const cases = [
    ['---\nid: intro\npath: /intro\ntitle: Intro\n---\n\n# Intro\n\nid: intro in the body stays.\n', '---\nid: intro-guides\npath: /intro\ntitle: Intro\n---\n\n# Intro\n\nid: intro in the body stays.\n'],
    ['---\r\nid: intro\r\npath: /intro\r\n---\r\n# X\r\n', '---\r\nid: intro-guides\r\npath: /intro\r\n---\r\n# X\r\n'],
    ['---\nid: "intro"   # stable\npath: /x\n---\n', '---\nid: "intro-guides"   # stable\npath: /x\n---\n'],
    ["---\nid:    'intro'\n---\n", "---\nid:    'intro-guides'\n---\n"],
    ['---\ntitle: Ünïcødé ✓\nid: intro\n---\n\nБукви ✓\n', '---\ntitle: Ünïcødé ✓\nid: intro-guides\n---\n\nБукви ✓\n'],
    ['---\nid: Bad ID\n---\n', '---\nid: intro-guides\n---\n'],
  ];
  for (const [input, expected] of cases) {
    const out = substituteFrontMatterId(bytes(input), 'intro-guides');
    assert.equal(text(out), expected);
    assert.ok(out instanceof Uint8Array);
  }
  // Same id: an equal copy.
  const same = bytes('---\nid: intro\n---\n');
  const copy = substituteFrontMatterId(same, 'intro');
  assert.deepEqual(copy, same);
  assert.notEqual(copy, same);
});

test('substituteFrontMatterId refuses what it cannot substitute safely', () => {
  assert.throws(() => substituteFrontMatterId(bytes('---\nid: a\n---\n'), 'Not Valid'), TypeError);
  for (const input of ['# no front matter\nid: a\n', '---\nid: a\n', '---\npath: /a\n---\n', '---\nid: a\nid: b\n---\n', '---\nid:\n  - a\n---\n', '---\nid: [a]\n---\n', '﻿---\nid: a\n---\n']) {
    assert.throws(() => substituteFrontMatterId(bytes(input), 'b'), Error, JSON.stringify(input));
  }
  // `id:` inside the body or an `ident:` key never counts.
  assert.throws(() => substituteFrontMatterId(bytes('---\nidentifier: a\n---\nid: a\n'), 'b'));
});

test('frontMatterId reads the native identity; isValidPageId is the content grammar', () => {
  assert.equal(frontMatterId(bytes('---\nid: help\npath: /help\n---\n')), 'help');
  assert.equal(frontMatterId(bytes('---\nid: "help" # c\n---\n')), 'help');
  assert.equal(frontMatterId(bytes('---\npath: /help\n---\n')), null);
  assert.equal(frontMatterId(bytes('no front matter')), null);
  assert.equal(isValidPageId('intro-2'), true);
  assert.equal(isValidPageId('Intro'), false);
  assert.equal(isValidPageId('a--b'), false);
  assert.equal(isValidPageId('x'.repeat(65)), false);
});

test('imageReferences lists local images with the engine rules, relative to the document', () => {
  const markdown = bytes([
    '---', 'id: a', 'path: /a', 'title: A', '---', '', '# A', '',
    '![one](./images/road.jpg) ![two](../shared/pic.png) ![dup](./images/road.jpg)',
    '![remote](https://example.com/x.jpg) ![abs](/x.jpg) ![svg](x.svg) ![out](../../x.png)',
    '', '```component', 'name: hero', 'title: T', 'image:', '  src: ./hero%20pic.webp', '  alt: Hero', '```', '',
  ].join('\n'));
  assert.deepEqual(imageReferences(markdown, 'guides/a.md'), [
    { reference: './images/road.jpg', path: 'guides/images/road.jpg' },
    { reference: '../shared/pic.png', path: 'shared/pic.png' },
    { reference: './hero%20pic.webp', path: 'guides/hero pic.webp' },
  ]);
});

// ValidateGeneratedPage runs the engine's own page validator.
test('validateGeneratedPage: the engine validator over one generated page (front matter, components, images)', async () => {
  const { validateGeneratedPage } = await import('../../dist/sources/plugin-helpers.js');
  const enc = (t) => new TextEncoder().encode(t);
  const ok = '---\nid: a\npath: /a\ntitle: A\n---\n\n# A\n\nText.\n';
  assert.deepEqual(await validateGeneratedPage(enc(ok), 'a.md'), []);
  assert.deepEqual((await validateGeneratedPage(enc('# no front matter\n'), 'a.md')).map((d) => d.code), ['CONTENT_FRONT_MATTER_MISSING']);
  const broken = await validateGeneratedPage(enc(`${ok}\n\`\`\`component nosuch\nx: 1\n\`\`\`\n\n![](images/x.jpg)\n`), 'docs/a.md');
  assert.deepEqual(broken.map((d) => [d.code, d.severity, d.line]), [['COMPONENT_FENCE_INFO', 'error', 11], ['CONTENT_IMAGE_ALT_MISSING', 'warning', 15]]);
  const { readFile } = await import('node:fs/promises');
  const { ROAD } = await import('./helpers.js');
  assert.deepEqual(await validateGeneratedPage(enc(`${ok}\n![Road](images/road.jpg)\n`), 'a.md', { media: { 'images/road.jpg': await readFile(ROAD) } }), []);
  assert.deepEqual((await validateGeneratedPage(enc(`${ok}\n![Road](images/road.jpg)\n`), 'a.md', { media: { 'images/road.jpg': enc('not an image') } })).map((d) => d.code), ['CONTENT_IMAGE_DECODE']);
  await assert.rejects(validateGeneratedPage(enc(ok), '../a.md'), TypeError);
});

test('validateGeneratedPage reports what a sync of the same page reports (no second rule set)', async () => {
  const { validateGeneratedPage } = await import('../../dist/sources/plugin-helpers.js');
  const { syncSource } = await import('../../dist/sources/coordinator.js');
  const { bundledRegistry } = await import('../../dist/sources/registry.js');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const pathMod = (await import('node:path')).default;
  const { NO_PUBLISHED, makeSite, removeDir, tempDir } = await import('./helpers.js');
  const text = '---\nid: a\npath: /a\ntitle: A\n---\n\n# A\n\n### skipped level\n\n```component nosuch\nx: 1\n```\n';
  const dir = await tempDir('vgp');
  try {
    await mkdir(pathMod.join(dir, 'content'), { recursive: true });
    await writeFile(pathMod.join(dir, 'content', 'a.md'), text);
    const registry = bundledRegistry();
    const site = makeSite({ dir, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }], registry });
    const synced = await syncSource(site, 'content', { registry, publishedPages: NO_PUBLISHED });
    const fromSync = synced.diagnostics.filter((d) => d.operation === 'sync' && d.code !== 'SOURCE_SYNC_FAILED').map((d) => [d.code, d.origin?.line ?? null]).filter(([c]) => !c.startsWith('SOURCE_'));
    const fromHelper = (await validateGeneratedPage(new TextEncoder().encode(text), 'a.md')).map((d) => [d.code, d.line]);
    assert.ok(fromHelper.length >= 2);
    assert.deepEqual(fromHelper, fromSync);
  } finally {
    await removeDir(dir);
  }
});
