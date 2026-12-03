// F04–F09, F14, diagnostic format, severity, ordering and read failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSite, formatDiagnostic } from '../../dist/content/index.js';
import { build, codes, keys, page } from './helpers.js';

const DIAGNOSTIC_KEYS = ['code', 'severity', 'file', 'line', 'column', 'component', 'field', 'message', 'fix'];

test('formatDiagnostic gives the §7.1 terminal form', () => {
  const diagnostic = {
    code: 'COMPONENT_FIELD_UNKNOWN',
    severity: 'error',
    file: 'content/questions.md',
    line: 12,
    column: 5,
    component: 'accordion',
    field: 'items[0].titel',
    message: 'Unknown field "titel" in accordion item.',
    fix: 'Did you mean "title"? Allowed item fields: title, answer.',
  };
  assert.equal(
    formatDiagnostic(diagnostic),
    'content/questions.md:12:5 error COMPONENT_FIELD_UNKNOWN accordion items[0].titel: Unknown field "titel" in accordion item.\n' +
      '    fix: Did you mean "title"? Allowed item fields: title, answer.',
  );
  assert.equal(
    formatDiagnostic({ ...diagnostic, component: null, field: null, fix: null, severity: 'warning', code: 'CONTENT_HEADING_SKIP', message: 'm' }),
    'content/questions.md:12:5 warning CONTENT_HEADING_SKIP: m',
  );
});

test('F04 duplicate key → content/questions.md:13:5 YAML_DUPLICATE_KEY accordion items[0].title', async () => {
  const site = await build('f04');
  const p = page(site, 'questions.md');
  assert.equal(p.body, null);
  assert.equal(p.diagnostics.length, 1);
  assert.equal(
    formatDiagnostic(p.diagnostics[0]),
    'content/questions.md:13:5 error YAML_DUPLICATE_KEY accordion items[0].title: Duplicate key "title".\n' +
      '    fix: Keep one `title` in this item.',
  );
});

test('F05 typo → COMPONENT_FIELD_UNKNOWN + COMPONENT_FIELD_MISSING at 12:5', async () => {
  const p = page(await build('f05'), 'questions.md');
  assert.equal(p.body, null);
  const unknown = p.diagnostics.find((d) => d.code === 'COMPONENT_FIELD_UNKNOWN');
  const missing = p.diagnostics.find((d) => d.code === 'COMPONENT_FIELD_MISSING');
  assert.equal(p.diagnostics.length, 2);
  assert.deepEqual(unknown, {
    code: 'COMPONENT_FIELD_UNKNOWN',
    severity: 'error',
    file: 'content/questions.md',
    line: 12,
    column: 5,
    component: 'accordion',
    field: 'items[0].titel',
    message: 'Unknown field "titel" in accordion item.',
    fix: 'Did you mean "title"? Allowed item fields: title, answer.',
  });
  assert.deepEqual([missing.line, missing.column, missing.field, missing.component], [12, 5, 'items[0].title', 'accordion']);
  assert.equal(missing.message, 'Accordion item is missing required field "title".');
  assert.equal(missing.fix, 'Add `title: <question text>`.');
});

test('F06 missing hero title → content/index.md:12:1 COMPONENT_FIELD_MISSING hero title', async () => {
  const p = page(await build('f06'), 'index.md');
  assert.equal(p.body, null);
  const errors = p.diagnostics.filter((d) => d.severity === 'error');
  assert.deepEqual(keys(errors), ['content/index.md:12:1 COMPONENT_FIELD_MISSING']);
  assert.equal(errors[0].component, 'hero');
  assert.equal(errors[0].field, 'title');
  assert.equal(errors[0].fix, 'Add `title: <heading text>`.');
});

test('F07 wrong types → COMPONENT_FIELD_TYPE ×2, no nested missing-field diagnostics', async () => {
  const site = await build('f07');
  const errors = site.diagnostics.filter((d) => d.severity === 'error');
  assert.deepEqual(keys(errors), [
    'content/index.md:13:8 COMPONENT_FIELD_TYPE',
    'content/questions.md:11:8 COMPONENT_FIELD_TYPE',
  ]);
  assert.equal(errors[0].message, 'Expected a string, found a number.');
  assert.equal(errors[0].fix, 'Quote it: `title: "2024"`.');
  assert.equal(errors[1].field, 'items');
  assert.equal(errors[1].message, 'Expected a list of items, found a string.');
  assert.match(errors[1].fix, /`- title:`/);
  for (const p of site.pages) assert.equal(p.body, null);
});

test('F08 duplicate id → CONTENT_ID_DUPLICATE in both files, naming the other', async () => {
  const site = await build('f08');
  const duplicates = site.diagnostics.filter((d) => d.code === 'CONTENT_ID_DUPLICATE');
  assert.deepEqual(
    duplicates.map((d) => formatDiagnostic(d).split('\n')[0]),
    [
      'content/about.md:2:5 error CONTENT_ID_DUPLICATE: Page ID "home" is also used by content/index.md.',
      'content/index.md:2:5 error CONTENT_ID_DUPLICATE: Page ID "home" is also used by content/about.md.',
    ],
  );
  for (const d of duplicates) assert.equal(d.fix, 'Give each page a unique `id`. Do not change the ID of an already published page.');
  for (const p of site.pages) {
    assert.equal(p.body, null, `${p.source} must not render`);
    assert.ok(p.diagnostics.some((d) => d.code === 'CONTENT_ID_DUPLICATE'));
  }
});

test('F09 duplicate path → CONTENT_PATH_DUPLICATE at 3:7 in both files', async () => {
  const site = await build('f09');
  assert.deepEqual(keys(site.diagnostics.filter((d) => d.code === 'CONTENT_PATH_DUPLICATE')), [
    'content/faq.md:3:7 CONTENT_PATH_DUPLICATE',
    'content/questions.md:3:7 CONTENT_PATH_DUPLICATE',
  ]);
  for (const p of site.pages) assert.equal(p.body, null);
});

const F14 = {
  'empty.md': ['1:1 CONTENT_EMPTY_FILE'],
  'whitespace.md': ['1:1 CONTENT_EMPTY_FILE'],
  'no-front-matter.md': ['1:1 CONTENT_FRONT_MATTER_MISSING'],
  'unclosed.md': ['1:1 CONTENT_FRONT_MATTER_MISSING'],
  'not-mapping.md': ['2:1 CONTENT_FRONT_MATTER_NOT_MAPPING'],
  'unknown-key.md': [], // `slug: x` is a page field (open front matter keys, 2026-11-14)
  'no-title.md': ['2:1 CONTENT_FRONT_MATTER_FIELD_MISSING'],
  'id-upper.md': ['2:5 CONTENT_ID_INVALID'],
  'id-number.md': ['2:5 CONTENT_FRONT_MATTER_FIELD_TYPE'],
  'path-upper.md': ['3:7 CONTENT_PATH_INVALID'],
  'path-reserved.md': ['3:7 CONTENT_PATH_RESERVED'],
  'no-body.md': ['1:1 CONTENT_H1_COUNT'],
  'two-h1.md': ['9:1 CONTENT_H1_COUNT'],
  'skip.md': ['9:1 CONTENT_HEADING_SKIP'],
  'duplicate-fm-key.md': ['5:1 YAML_DUPLICATE_KEY'],
  'fm-tag.md': ['4:8 YAML_UNSUPPORTED'],
};

test('F14 empty and malformed files yield the specified codes and positions', async () => {
  const site = await build('f14');
  assert.deepEqual(site.pages.map((p) => p.source).sort(), [...Object.keys(F14), 'yaml-syntax.md'].sort());
  for (const [source, expected] of Object.entries(F14)) {
    const p = page(site, source);
    assert.deepEqual(p.diagnostics.map((d) => `${d.line}:${d.column} ${d.code}`), expected, source);
  }
});

test('F14 details: fixes, severities, metadata and rendering', async () => {
  const site = await build('f14');
  assert.equal(page(site, 'id-upper.md').diagnostics[0].fix, '`id: home`');
  assert.equal(page(site, 'path-upper.md').diagnostics[0].fix, '`path: /questions`');
  assert.match(page(site, 'id-number.md').diagnostics[0].fix, /id: "42"/);
  const syntax = page(site, 'yaml-syntax.md').diagnostics;
  assert.deepEqual(codes(syntax), ['YAML_SYNTAX']);
  assert.equal(syntax[0].line, 4); // inside the front matter, absolute file line
  const skip = page(site, 'skip.md');
  assert.equal(skip.diagnostics[0].severity, 'warning');
  assert.notEqual(skip.body, null, 'a warning does not block rendering');
  assert.match(skip.body, /<h3>B<\/h3>/);
  // unknown-key.md renders: its `slug: x` is a page field (open front matter keys, 2026-11-14).
  assert.deepEqual(page(site, 'unknown-key.md').fields, { slug: 'x' });
  for (const p of site.pages) {
    if (p.source !== 'skip.md' && p.source !== 'unknown-key.md') assert.equal(p.body, null, p.source);
  }
  const idUpper = page(site, 'id-upper.md');
  assert.equal(idUpper.id, null);
  assert.equal(idUpper.path, '/id-upper');
  assert.equal(page(site, 'path-reserved.md').path, null);
  assert.equal(page(site, 'empty.md').title, null);
});

test('dot files, dot directories and non-.md files are not pages', async () => {
  const site = await build('f14');
  assert.ok(site.pages.every((p) => !p.source.startsWith('.') && !p.source.includes('/.') && p.source.endsWith('.md')));
});

test('every diagnostic has exactly the §7.1 keys and the catalogue severity; site list is sorted', async () => {
  const all = [];
  for (const name of ['f04', 'f05', 'f06', 'f07', 'f08', 'f09', 'f10', 'f12', 'f13', 'f14', 'ac2']) {
    const site = await build(name);
    all.push(...site.diagnostics);
    const sorted = [...site.diagnostics].sort((a, b) =>
      a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column,
    );
    assert.deepEqual(keys(site.diagnostics), keys(sorted), `${name} sorted`);
    const fromPages = site.pages.flatMap((p) => p.diagnostics);
    assert.equal(site.diagnostics.length, fromPages.length, `${name} site list = all page diagnostics`);
    for (const d of fromPages) assert.ok(site.diagnostics.includes(d));
    for (const p of site.pages) {
      assert.ok(p.diagnostics.every((d) => d.file === p.file), `${p.source} diagnostics belong to the page`);
      assert.equal(p.body === null, p.diagnostics.some((d) => d.severity === 'error'), `${p.source} body null iff errors`);
    }
  }
  const warnings = new Set(['CONTENT_HEADING_SKIP', 'CONTENT_LINK_UNKNOWN_PATH', 'CONTENT_IMAGE_ALT_MISSING', 'COMPONENT_FENCE_CASE']);
  for (const d of all) {
    assert.deepEqual(Object.keys(d), DIAGNOSTIC_KEYS);
    assert.equal(d.severity, warnings.has(d.code) ? 'warning' : 'error', d.code);
    assert.ok(Number.isInteger(d.line) && d.line >= 1 && Number.isInteger(d.column) && d.column >= 1);
    assert.equal(typeof d.message, 'string');
    assert.ok(d.fix === null || typeof d.fix === 'string');
  }
});

test('CONTENT_LINK_UNKNOWN_PATH warns for path-absolute links matching no page or reserved prefix', async () => {
  const f03 = await build('f03'); // links to /questions, which this site lacks
  const warning = f03.diagnostics.find((d) => d.code === 'CONTENT_LINK_UNKNOWN_PATH');
  assert.deepEqual([warning.file, warning.line, warning.column, warning.severity], ['content/index.md', 9, 36, 'warning']);
  assert.notEqual(page(f03, 'index.md').body, null);
  const site = await build('site'); // /questions exists
  assert.equal(site.diagnostics.length, 0);
  const f13 = await build('f13'); // /media/... is reserved, ../x and #top are not path-absolute
  assert.equal(page(f13, 'allowed-links.md').diagnostics.length, 0);
});

test('read failures: invalid UTF-8, too large, unreadable, missing root; BOM is removed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-content-'));
  try {
    const content = path.join(dir, 'content');
    await mkdir(content);
    await writeFile(path.join(content, 'bad.md'), Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a]));
    await writeFile(path.join(content, 'big.md'), Buffer.alloc(1024 * 1024 + 1, 0x61));
    await writeFile(path.join(content, 'bom.md'), `﻿---\nid: bom\npath: /bom\ntitle: BOM\n---\n\n# BOM\n`);
    const locked = path.join(content, 'locked.md');
    await writeFile(locked, '---\nid: locked\npath: /locked\ntitle: L\n---\n\n# L\n');
    const canLock = typeof process.getuid === 'function' && process.getuid() !== 0;
    if (canLock) await chmod(locked, 0o000);

    const site = await buildSite({ cwd: dir });
    assert.deepEqual(page(site, 'bad.md').diagnostics.map((d) => `${d.file}:${d.line}:${d.column} ${d.code}`), ['content/bad.md:1:1 CONTENT_ENCODING']);
    assert.deepEqual(codes(page(site, 'big.md').diagnostics), ['CONTENT_FILE_TOO_LARGE']);
    const bom = page(site, 'bom.md');
    assert.deepEqual(bom.diagnostics, []);
    assert.equal(bom.id, 'bom');
    assert.equal(bom.body, '<h1>BOM</h1>');
    if (canLock) {
      assert.deepEqual(codes(page(site, 'locked.md').diagnostics), ['CONTENT_READ_FAILED']);
      await chmod(locked, 0o644);
    }

    const missing = await buildSite({ cwd: dir, contentRoot: path.join(dir, 'nope') });
    assert.deepEqual(missing.pages, []);
    assert.deepEqual(keys(missing.diagnostics), ['nope:1:1 CONTENT_READ_FAILED']);

    const custom = await buildSite({ cwd: path.dirname(dir), contentRoot: content });
    assert.equal(page(custom, 'bom.md').file, `${path.basename(dir)}/content/bom.md`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('path segments may join letters and digits with single - or _', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-content-'));
  try {
    const content = path.join(dir, 'content');
    await mkdir(content);
    const write = (file, id, pagePath) => writeFile(path.join(content, file), `---\nid: ${id}\npath: ${pagePath}\ntitle: T\n---\n\n# T\n`);
    await write('ok.md', 'ok', '/lessons/plant_basics/plant_watering-2');
    await write('double.md', 'double', '/a__b');
    await write('leading.md', 'leading', '/_a');
    await write('mixed.md', 'mixed', '/a_-b');
    const site = await buildSite({ cwd: dir });
    const ok = page(site, 'ok.md');
    assert.deepEqual(ok.diagnostics, []);
    assert.equal(ok.path, '/lessons/plant_basics/plant_watering-2');
    for (const [file, fix] of [['double.md', '`path: /a_b`'], ['leading.md', '`path: /a`'], ['mixed.md', '`path: /a-b`']]) {
      const [diagnostic] = page(site, file).diagnostics;
      assert.equal(diagnostic.code, 'CONTENT_PATH_INVALID', file);
      assert.match(diagnostic.message, /joined by single - or _/, file);
      assert.equal(diagnostic.fix, fix, file);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildSite throws only for programmer errors', async () => {
  await assert.rejects(buildSite({ cwd: 'relative/path' }), TypeError);
});
