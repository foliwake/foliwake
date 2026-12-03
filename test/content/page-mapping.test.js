// Values from a source path mapping meet the front matter (content-components.md §2.2, "Values from a
// source path mapping"): buildSite `mapper` over real files, the rules from src/sources/mappings.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSite } from '../../dist/content/index.js';
import { pageMapperOf } from '../../dist/sources/mappings.js';
import { page } from './helpers.js';

const RULES = [
  { match: 'README.md', ignore: true },
  { match: 'about.md', metadata: { section: 'info' } },
  {
    match: '{*}[{topic}]/{*}[{subtopic}]/{lang}.md',
    path: '/lessons/ge/{topic}/{subtopic}/{lang}',
    metadata: { country: 'ge', topic: '{topic}', subtopics: ['{subtopic}'], lang: '{lang}', description: 'Lesson {subtopic}' },
  },
];

// Builds the files (name → front matter lines after `id`) with the mapper of RULES.
async function build(files, rules = RULES) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-mapping-'));
  try {
    const content = path.join(dir, 'content');
    for (const [name, lines] of Object.entries(files)) {
      const file = path.join(content, ...name.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      const id = name.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
      await writeFile(file, ['---', `id: ${id}`, ...lines, '---', '', '# T', ''].join('\n'));
    }
    return await buildSite({ cwd: dir, mapper: rules ? pageMapperOf([{ prefix: '', source: 'gadget-ge', rules }]) : null });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const brief = (diagnostics) => diagnostics.map((d) => `${d.line}:${d.column} ${d.severity} ${d.code} ${d.field}`);
const LESSON = '1. Основы [plant_basics]/1. Полив [plant_watering]/ru.md';

test('a lesson with title only: path, language and fields from the rule', async () => {
  const site = await build({ [LESSON]: ['title: Основы полива'] });
  const lesson = page(site, LESSON);
  assert.deepEqual(lesson.diagnostics, []);
  assert.equal(lesson.path, '/lessons/ge/plant_basics/plant_watering/ru');
  assert.equal(lesson.lang, 'ru');
  assert.equal(lesson.description, 'Lesson plant_watering');
  assert.deepEqual(lesson.fields, { country: 'ge', topic: 'plant_basics', subtopics: ['plant_watering'] });
  assert.notEqual(lesson.body, null);
});

test('the front matter wins key by key: a list as a whole; a path with a warning', async () => {
  const site = await build({
    [LESSON]: ['path: /lessons/ge/x', 'title: T', 'subtopics: [brakes_steering, tires]', 'description: Own'],
    'A [t]/B [s]/en.md': ['title: T', 'path: /lessons/ge/t/s/en'],
  });
  const lesson = page(site, LESSON);
  assert.equal(lesson.path, '/lessons/ge/x');
  assert.equal(lesson.description, 'Own');
  assert.deepEqual(lesson.fields, { country: 'ge', topic: 'plant_basics', subtopics: ['brakes_steering', 'tires'] });
  assert.deepEqual(brief(lesson.diagnostics), ['3:7 warning CONTENT_PATH_OVERRIDES_MAPPING path']);
  const expected = 'The page path /lessons/ge/x is taken from the front matter; rule 3 of source "gadget-ge" would give /lessons/ge/plant_basics/plant_watering/ru.';
  assert.equal(lesson.diagnostics[0].message, expected);
  assert.match(page(site, 'A [t]/B [s]/en.md').diagnostics[0].message, /gives the same path/);
});

test('a field one letter from a rule field is suspect; the rule field itself is not', async () => {
  const site = await build({ [LESSON]: ['title: T', 'subtopcs: [a]', 'country: am'] });
  const lesson = page(site, LESSON);
  assert.deepEqual(brief(lesson.diagnostics), ['4:1 warning CONTENT_FRONT_MATTER_FIELD_SUSPECT subtopcs']);
  assert.match(lesson.diagnostics[0].message, /one letter away from "subtopics", a field the source's path mappings write/);
  assert.equal(lesson.fields.country, 'am');
});

test('ignored files are no pages; unmapped and invalid files are errors; two files on one path are both refused', async () => {
  const site = await build({
    'README.md': [],
    'notes.md': ['title: N', 'path: /notes'],
    'X [Bad]/Y [s]/ru.md': ['title: T'],
    'A [t]/B [s]/ru.md': ['title: T'],
    'A2 [t]/B2 [s]/ru.md': ['title: T'],
    'about.md': ['title: About'],
  });
  assert.deepEqual(site.pages.map((p) => p.source), ['A [t]/B [s]/ru.md', 'A2 [t]/B2 [s]/ru.md', 'X [Bad]/Y [s]/ru.md', 'about.md', 'notes.md']);
  assert.deepEqual(brief(page(site, 'notes.md').diagnostics), ['1:1 error SOURCE_PATH_UNMAPPED null']);
  assert.deepEqual(brief(page(site, 'X [Bad]/Y [s]/ru.md').diagnostics), ['1:1 error SOURCE_MAPPING_VALUE_INVALID null']);
  assert.equal(page(site, 'X [Bad]/Y [s]/ru.md').path, null);
  for (const file of ['A [t]/B [s]/ru.md', 'A2 [t]/B2 [s]/ru.md']) {
    assert.deepEqual(brief(page(site, file).diagnostics), ['1:1 error CONTENT_PATH_DUPLICATE null']);
  }
  // A rule without `path`: the file's own path is required, as without mappings.
  assert.deepEqual(brief(page(site, 'about.md').diagnostics), ['2:1 error CONTENT_FRONT_MATTER_FIELD_MISSING path']);
  assert.deepEqual(page(site, 'about.md').fields, { section: 'info' });
});

test('without a mapper nothing changes: a missing path is an error', async () => {
  const site = await build({ [LESSON]: ['title: T'] }, null);
  assert.deepEqual(brief(page(site, LESSON).diagnostics), ['2:1 error CONTENT_FRONT_MATTER_FIELD_MISSING path']);
});

test('the fields of the file and of the rule together stay within the page field limit', async () => {
  const own = (n) => Array.from({ length: n }, (_, i) => `f${i}: x`);
  // 29 own fields, `country` written in both (counted once), `topic` and `subtopics` from the rule: 32.
  const within = page(await build({ [LESSON]: ['title: T', ...own(29), 'country: am'] }), LESSON);
  assert.deepEqual(within.diagnostics, []);
  // 30 own fields and the rule's three: 33.
  const over = page(await build({ [LESSON]: ['title: T', ...own(30)] }), LESSON);
  assert.deepEqual(brief(over.diagnostics), ['1:1 error CONTENT_FRONT_MATTER_FIELD_LIMIT fields']);
});

test('a page records the values its rule gave it; they are part of its input digest', async () => {
  const { pageInputDigest } = await import('../../dist/shared/page-inputs.js');
  const lesson = page(await build({ [LESSON]: ['title: T'] }), LESSON);
  assert.equal(lesson.mapped.path, '/lessons/ge/plant_basics/plant_watering/ru');
  const markdownBytes = new TextEncoder().encode('---\nid: a\n---\n');
  assert.equal(pageInputDigest({ markdownBytes }), pageInputDigest({ markdownBytes, mapped: undefined }), 'without values: the digest as before');
  const other = { ...lesson.mapped, fields: { ...lesson.mapped.fields, country: 'am' } };
  assert.notEqual(pageInputDigest({ markdownBytes, mapped: lesson.mapped }), pageInputDigest({ markdownBytes, mapped: other }));
  assert.equal(Object.hasOwn(page(await build({ 'about.md': ['title: A', 'path: /about'] }, null), 'about.md'), 'mapped'), false);
});

// Writes raw files (name → text) and builds them with the mapper of `rules` (null: no mapper).
async function buildRaw(files, rules = RULES) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-mapping-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(dir, 'content', ...name.split('/'));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text);
    }
    const pageIds = new Map(Object.keys(files).map((name) => [name, `p-${name.length}`]));
    return await buildSite({ cwd: dir, mapper: rules ? pageMapperOf([{ prefix: '', source: 'gadget-ge', rules, pageIds }]) : null });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const QUESTIONS = { match: '{*}[{topic}]/{*}[{subtopic}]/questions.md', path: '/lessons/ge/{topic}/{subtopic}/questions', metadata: { title: 'Exam questions' } };

test('a file a rule matched may leave its front matter out; the rule gives every value', async () => {
  const file = 'A [t]/B [s]/questions.md';
  const site = await buildRaw({ [file]: '# Questions\n\n- 593\n' }, [QUESTIONS, ...RULES]);
  const questions = page(site, file);
  assert.deepEqual(questions.diagnostics, []);
  assert.equal(questions.path, '/lessons/ge/t/s/questions');
  assert.equal(questions.title, 'Exam questions');
  assert.notEqual(questions.body, null);
});

test('without front matter, a key the rule does not give is named with the rule; no rule keeps the error', async () => {
  const site = await buildRaw({ [LESSON]: '# Основы\n' });
  const lesson = page(site, LESSON);
  assert.deepEqual(brief(lesson.diagnostics), ['1:1 error CONTENT_FRONT_MATTER_FIELD_MISSING title']);
  assert.equal(lesson.diagnostics[0].message, 'The file has no front matter, and rule 3 of source "gadget-ge" gives no "title".');
  assert.match(lesson.diagnostics[0].fix, /^Start the file with front matter: .* Or give it in rule 3 of source "gadget-ge": "metadata.title"\.$/);
  // An unclosed `---` is still missing front matter, rule or not.
  const unclosed = page(await buildRaw({ [LESSON]: '---\ntitle: T\n\n# T\n' }), LESSON);
  assert.deepEqual(page(await buildRaw({ [LESSON]: '---\r# T\r' }), LESSON).diagnostics.map((d) => d.code), ['CONTENT_FRONT_MATTER_MISSING']);
  assert.deepEqual(brief(unclosed.diagnostics), ['1:1 error CONTENT_FRONT_MATTER_MISSING null']);
  assert.match(unclosed.diagnostics[0].fix, /^Close the front matter/);
  // Another thematic break on line 1 is page text.
  assert.deepEqual(page(await buildRaw({ [LESSON]: '***\n\n# T\n' }), LESSON).diagnostics.map((d) => d.code), ['CONTENT_FRONT_MATTER_FIELD_MISSING']);
  // No mapper: the error as before, with the keys the file must write.
  const plain = page(await buildRaw({ 'a.md': '# A\n' }, null), 'a.md');
  assert.deepEqual(brief(plain.diagnostics), ['1:1 error CONTENT_FRONT_MATTER_MISSING null']);
  assert.match(plain.diagnostics[0].fix, /`id:`, `path:` and `title:` lines/);
});

test('front matter that is not key: value lines says how to write them, without id/path advice under a rule', async () => {
  const site = await buildRaw({ [LESSON]: '---\nПросто текст\n---\n# T\n' });
  const [mapped] = page(site, LESSON).diagnostics;
  assert.equal(mapped.code, 'CONTENT_FRONT_MATTER_NOT_MAPPING');
  assert.equal(mapped.fix, 'Between the `---` lines write one `key: value` per line, such as `description: Short description`. This page needs `title:`.');
  const unmapped = page(await buildRaw({ 'b.md': '---\n- a\n---\n# T\n' }, null), 'b.md').diagnostics[0];
  assert.match(unmapped.fix, /This page needs `id:`, `path:` and `title:`\.$/);
  const syntax = page(await buildRaw({ [LESSON]: '---\ntitle: [T\n---\n# T\n' }), LESSON).diagnostics[0];
  assert.equal(syntax.code, 'YAML_SYNTAX');
  assert.match(syntax.fix, /write one `key: value` per line/);
});
