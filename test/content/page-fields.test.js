// Page fields: open front matter keys (content-components.md §2.2 "Page fields").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSite } from '../../dist/content/index.js';
import { page } from './helpers.js';

// Builds one site of pages given as front matter lines (after id, path and title).
async function buildPages(pages) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-fields-'));
  try {
    const content = path.join(dir, 'content');
    await mkdir(content);
    for (const [name, lines] of Object.entries(pages)) {
      const front = ['---', `id: ${name}`, `path: /${name}`, 'title: T', ...lines, '---', '', '# T', ''].join('\n');
      await writeFile(path.join(content, `${name}.md`), front);
    }
    return await buildSite({ cwd: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const brief = (diagnostics) => diagnostics.map((d) => `${d.line}:${d.column} ${d.severity} ${d.code} ${d.field}`);

test('a text or a list of texts is kept, in front matter order; known keys keep their own place', async () => {
  const site = await buildPages({
    lesson: ['country: ge', 'subtopics: [plant_watering, "two words"]', 'topic: plant_basics', 'lang: ru', 'empty_list: []', 'nothing:'],
    plain: [],
  });
  const lesson = page(site, 'lesson.md');
  assert.deepEqual(lesson.diagnostics, []);
  assert.deepEqual(lesson.fields, { country: 'ge', subtopics: ['plant_watering', 'two words'], topic: 'plant_basics', empty_list: [] });
  assert.deepEqual(Object.keys(lesson.fields), ['country', 'subtopics', 'topic', 'empty_list']);
  assert.equal(lesson.lang, 'ru');
  assert.notEqual(lesson.body, null);
  // A page without fields has no `fields` key: its result is as before.
  assert.equal(Object.hasOwn(page(site, 'plain.md'), 'fields'), false);
});

test('values are never coerced: numbers, booleans, mappings and nested lists are refused', async () => {
  const site = await buildPages({
    number: ['year: 42'],
    date: ['published: 2026-11-14'],
    boolean: ['draft: true'],
    mapping: ['meta: {a: b}'],
    nested: ['tags: [a, [b]]'],
    'item-number': ['tags: [a, 7]'],
  });
  assert.deepEqual(brief(page(site, 'number.md').diagnostics), ['5:7 error CONTENT_FRONT_MATTER_FIELD_TYPE year']);
  assert.equal(page(site, 'number.md').diagnostics[0].fix, 'Quote it: `year: "42"`.');
  assert.equal(page(site, 'number.md').body, null);
  // The front matter YAML has no date type: a date is text.
  assert.deepEqual(page(site, 'date.md').fields, { published: '2026-11-14' });
  assert.deepEqual(brief(page(site, 'boolean.md').diagnostics), ['5:8 error CONTENT_FRONT_MATTER_FIELD_TYPE draft']);
  assert.match(page(site, 'mapping.md').diagnostics[0].message, /must be text or a list of texts, found a mapping/);
  assert.match(page(site, 'nested.md').diagnostics[0].message, /Item 2 of front matter field "tags" must be text, found a list/);
  assert.equal(page(site, 'item-number.md').diagnostics[0].fix, 'Quote it: "7".');
  for (const name of ['number', 'boolean', 'mapping', 'nested', 'item-number']) {
    assert.equal(Object.hasOwn(page(site, `${name}.md`), 'fields'), false, name);
  }
});

test('limits: 500 characters per value, 20 items per list, 32 fields per page, one line of text', async () => {
  const fields = Array.from({ length: 33 }, (_, i) => `f${i}: x`);
  const site = await buildPages({
    long: [`note: "${'я'.repeat(501)}"`],
    fits: [`note: "${'я'.repeat(500)}"`],
    items: [`tags: [${Array.from({ length: 21 }, (_, i) => `t${i}`).join(', ')}]`],
    many: fields,
    full: [...fields.slice(0, 32), 'nothing:'],
    control: ['note: "a\\nb"'],
    'control-item': ['tags: ["a\\tb"]'],
  });
  assert.match(page(site, 'long.md').diagnostics[0].message, /has 501 characters; at most 500/);
  assert.equal(page(site, 'long.md').diagnostics[0].code, 'CONTENT_FRONT_MATTER_FIELD_LIMIT');
  assert.deepEqual(page(site, 'fits.md').diagnostics, []);
  assert.match(page(site, 'items.md').diagnostics[0].message, /lists 21 items; at most 20/);
  const many = page(site, 'many.md');
  assert.deepEqual(brief(many.diagnostics), ['37:1 error CONTENT_FRONT_MATTER_FIELD_LIMIT f32']);
  // A key without a value is no key: it never counts towards the limit, wherever it is.
  assert.deepEqual(page(site, 'full.md').diagnostics, []);
  assert.equal(Object.keys(page(site, 'full.md').fields).length, 32);
  assert.match(page(site, 'control.md').diagnostics[0].message, /one line of text without control characters/);
  assert.match(page(site, 'control-item.md').diagnostics[0].message, /Item 1 of front matter field "tags" must be one line/);
});

test('names: a key that is not a field name is refused; one close to a known key is kept with a warning', async () => {
  const site = await buildPages({
    upper: ['Slug: x'],
    dashed: ['sub-topic: x'],
    'long-name': [`a${'b'.repeat(32)}: x`],
    typo: ['descripton: About', 'templte: lesson', 'subtopics: [a]'],
  });
  const upper = page(site, 'upper.md').diagnostics;
  assert.deepEqual(brief(upper), ['5:1 error CONTENT_FRONT_MATTER_FIELD_UNKNOWN Slug']);
  assert.match(upper[0].message, /Unknown front matter key "Slug", and not a page field name/);
  assert.match(upper[0].fix, /other keys are page fields named with a lower-case letter/);
  assert.deepEqual(brief(page(site, 'dashed.md').diagnostics), ['5:1 error CONTENT_FRONT_MATTER_FIELD_UNKNOWN sub-topic']);
  assert.deepEqual(brief(page(site, 'long-name.md').diagnostics), [`5:1 error CONTENT_FRONT_MATTER_FIELD_UNKNOWN a${'b'.repeat(32)}`]);
  const typo = page(site, 'typo.md');
  assert.deepEqual(brief(typo.diagnostics), [
    '5:1 warning CONTENT_FRONT_MATTER_FIELD_SUSPECT descripton',
    '6:1 warning CONTENT_FRONT_MATTER_FIELD_SUSPECT templte',
  ]);
  assert.equal(typo.diagnostics[0].fix, 'Did you mean "description"? Rename the key if so.');
  assert.match(typo.diagnostics[1].message, /one letter away from "template"/);
  assert.deepEqual(typo.fields, { descripton: 'About', templte: 'lesson', subtopics: ['a'] });
  assert.notEqual(typo.body, null, 'a warning does not block rendering');
});
