// Fence form of the `question` component (content-components.md §4.6, owner
// decisions 2026-10-25): typed answer options with stable IDs, correct answers
// as option IDs (single: exactly one; multiple: at least one), required
// `version: "1"`, unique question IDs per page, `ru`/`en`/`ka` fixed text
// (`ka` pending native-speaker review), text-only rendering under the
// sanitizer allow-list, and "used ⇒ declared" for frontends.
import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSite } from '../../dist/content/index.js';
import { QUESTION_TEXT, SANITIZE_SCHEMA, mdastToHast, questionFenceHast, sanitizeHast, serializeHast } from '../../dist/content/render.js';
import { COMPONENT_SCHEMAS, OPTION_ID_PATTERN, OPTIONAL_COMPONENT_SCHEMAS } from '../../dist/content/schemas.js';
import { checkUsedComponents } from '../../dist/content/descriptor-check.js';
import { assertComponentsDeclared } from '../../dist/publish/code.js';
import { dom } from './helpers.js';

/** One site with the given pages: { file: { lang, body } }. Returns pages by source. */
async function site(pages) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-question-fence-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    for (const [file, { lang = null, body }] of Object.entries(pages)) {
      const id = file.replace(/\.md$/, '');
      const front = ['---', `id: ${id}`, `path: /${id}`, `title: ${id}`, ...(lang ? [`lang: ${lang}`] : []), '---'];
      await writeFile(path.join(dir, 'content', file), `${front.join('\n')}\n# T\n\n${body}\n`);
    }
    const built = await buildSite({ cwd: dir });
    return Object.fromEntries(built.pages.map((p) => [p.source, p]));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const one = async (body, lang = 'ru') => (await site({ 'p.md': { lang, body } }))['p.md'];
// Front matter is 5 or 6 lines, then `# T` and a blank line: body line n is file line FIRST + n - 1.
const FIRST = 9; // with lang
const errs = (p) => p.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code}:${d.line}:${d.column}:${d.field}`);
const codes = (p) => p.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);

/** A fence; `fields` overrides lines by key (null removes the line). Values are written as given. */
function fence(fields = {}) {
  const base = {
    id: '"q-3f9a1c2e7b"',
    version: '"1"',
    select: '"single"',
    prompt: '"Вы стоите перед грядкой. Можно начинать полив?"',
    options: '\n  a1: "Да"\n  a2: "Нет, нужно ждать"',
    correct: '"a2"',
    explanation: '"Нет. Пока земля мокрая, поливать нельзя."',
    ...fields,
  };
  const lines = ['```component', 'name: question'];
  for (const [key, value] of Object.entries(base)) if (value !== null) lines.push(value.startsWith('\n') ? `${key}:${value}` : `${key}: ${value}`);
  lines.push('```');
  return lines.join('\n');
}

const SINGLE_HTML = `<div data-component="question" class="question" data-question-id="q-3f9a1c2e7b" data-select="single" data-version="1">
<form data-field="question" data-correct="a2" method="dialog">
<fieldset>
<legend data-field="prompt">Вы стоите перед грядкой. Можно начинать полив?</legend>
<div data-field="options">
<label data-item data-option-id="a1"><input type="radio" name="answer" value="a1"> <span data-field="text">Да</span></label>
<label data-item data-option-id="a2"><input type="radio" name="answer" value="a2"> <span data-field="text">Нет, нужно ждать</span></label>
</div>
</fieldset>
<details data-field="explanation">
<summary>Ответ и пояснения</summary>
<p data-field="answer">Верный ответ: <strong>Нет, нужно ждать</strong></p>
<p data-field="feedback">Нет. Пока земля мокрая, поливать нельзя.</p>
</details>
</form>
</div>`;

test('schema: question is an optional fence component, not in the catalogue every frontend declares', () => {
  assert.deepEqual(Object.keys(COMPONENT_SCHEMAS).sort(), ['accordion', 'hero', 'lesson']);
  assert.deepEqual(Object.keys(OPTIONAL_COMPONENT_SCHEMAS), ['question', 'embed']);
  assert.deepEqual(Object.keys(OPTIONAL_COMPONENT_SCHEMAS.question.fields), ['id', 'version', 'select', 'prompt', 'options', 'correct', 'explanation']);
  assert.ok(Object.isFrozen(OPTIONAL_COMPONENT_SCHEMAS.question.fields.select.values));
  // Stable option ID rule: a source ID starting with a letter.
  for (const ok of ['a1', 'a12', 'opt_b', 'Z-9']) assert.ok(OPTION_ID_PATTERN.test(ok), ok);
  for (const bad of ['1', '1a', '-a', 'а1', 'a 1', '', 'x'.repeat(65)]) assert.ok(!OPTION_ID_PATTERN.test(bad), bad);
});

test('single: exact HTML; no opt-in needed; components list question; prompt is not a heading', async () => {
  const p = await one(`Текст до вопроса.\n\n${fence()}\n\nТекст после вопроса.`);
  assert.deepEqual(errs(p), []);
  assert.deepEqual(p.components, ['question']);
  assert.equal(p.body, `<h1>T</h1>\n<p>Текст до вопроса.</p>\n${SINGLE_HTML}\n<p>Текст после вопроса.</p>`);
});

test('multiple: checkboxes, data-correct lists the IDs, the answer line names every correct option', async () => {
  const p = await one(fence({ select: '"multiple"', options: '\n  a1: "Корень"\n  a2: "Лист"\n  a3: "Стебель"\n  a4: "Цветок"', correct: '"a1, a3"' }));
  assert.deepEqual(errs(p), []);
  const tree = dom(p.body);
  const section = tree.children[1];
  assert.equal(section.properties.dataSelect, 'multiple');
  assert.match(p.body, /<form data-field="question" data-correct="a1 a3" method="dialog">/);
  assert.equal((p.body.match(/<input type="checkbox" name="answer" value="a\d">/g) ?? []).length, 4);
  assert.doesNotMatch(p.body, /type="radio"/);
  assert.match(p.body, /<p data-field="answer">Верные ответы: <strong>Корень<\/strong>, <strong>Стебель<\/strong><\/p>/);
  // One correct option on a multiple question is valid (≥ 1) and uses the singular line.
  const single = await one(fence({ select: '"multiple"', correct: '"a2"' }));
  assert.deepEqual(errs(single), []);
  assert.match(single.body, /Верный ответ: <strong>Нет, нужно ждать<\/strong>/);
});

test('correctness is bound to option IDs: independent of option order and of translated text', async () => {
  const pages = await site({
    'ru.md': { lang: 'ru', body: fence({ select: '"multiple"', options: '\n  a1: "Корень"\n  a2: "Лист"\n  a3: "Стебель"', correct: '"a3, a1"' }) },
    'reordered.md': { lang: 'ru', body: fence({ select: '"multiple"', options: '\n  a3: "Стебель"\n  a1: "Корень"\n  a2: "Лист"', correct: '"a1 a3"' }) },
    'ka.md': { lang: 'ka', body: fence({ select: '"multiple"', prompt: '"შეგიძლიათ მორწყვის დაწყება?"', options: '\n  a1: "ფესვი"\n  a2: "ფოთოლი"\n  a3: "ღერო"', correct: '"a1,a3"', explanation: '"„ციტატა“ — (50 %) «ტექსტი»"' }) },
  });
  const facts = (p) => {
    const ids = [...p.body.matchAll(/data-option-id="(a\d)"/g)].map((m) => m[1]);
    const correct = /data-correct="([^"]+)"/.exec(p.body)[1].split(' ');
    return { ids: [...ids].sort(), correct: [...correct].sort(), id: /data-question-id="([^"]+)"/.exec(p.body)[1] };
  };
  for (const p of Object.values(pages)) assert.deepEqual(errs(p), [], p.source);
  assert.deepEqual(facts(pages['reordered.md']), facts(pages['ru.md']));
  assert.deepEqual(facts(pages['ka.md']), facts(pages['ru.md']));
  // The display order is the authored order; the correct set does not move with it.
  assert.deepEqual([...pages['reordered.md'].body.matchAll(/data-option-id="(a\d)"/g)].map((m) => m[1]), ['a3', 'a1', 'a2']);
  assert.match(pages['ka.md'].body, /„ციტატა“ — \(50 %\) «ტექსტი»/);
});

test('localisation: ru, en and ka fixed text (ka pending native-speaker review); no lang → en; other languages are an error', async () => {
  assert.deepEqual(Object.keys(QUESTION_TEXT), ['ru', 'en', 'ka']);
  for (const strings of Object.values(QUESTION_TEXT)) assert.deepEqual(Object.keys(strings), ['explanation', 'correctAnswer', 'correctAnswers']);
  const en = await one(fence(), null);
  assert.match(en.body, /<summary>Answer and explanation<\/summary>/);
  assert.match(en.body, /Correct answer: <strong>/);
  const ka = await one(fence({ select: '"multiple"', correct: '"a1, a2"' }), 'ka');
  assert.match(ka.body, /<summary>პასუხი და განმარტება<\/summary>/);
  assert.match(ka.body, /სწორი პასუხები: <strong>/);
  const kaGe = await one(fence(), 'ka-GE');
  assert.match(kaGe.body, /სწორი პასუხი: <strong>/);
  const de = await one(fence(), 'de');
  assert.deepEqual(errs(de), [`COMPONENT_QUESTION_LANGUAGE:${FIRST}:1:null`]);
  assert.match(de.diagnostics[0].message, /supported: ru, en, ka/);
  assert.equal(de.body, null);
});

test('validation: required fields, version, select, options, correct — each a diagnostic at its line', async () => {
  const at = (n) => FIRST + n; // fence line n (0 = the opening ```)
  // Missing required fields are reported at the start of the mapping (line of `name:`).
  assert.deepEqual(errs(await one(fence({ id: null, explanation: null }))), [`COMPONENT_FIELD_MISSING:${at(1)}:1:explanation`, `COMPONENT_FIELD_MISSING:${at(1)}:1:id`]);
  // Unknown version (also the sidebar's "version 2" case) and an unquoted number.
  assert.deepEqual(errs(await one(fence({ version: '"2"' }))), [`COMPONENT_VERSION_UNSUPPORTED:${at(3)}:10:version`]);
  assert.deepEqual(errs(await one(fence({ version: '1' }))), [`COMPONENT_FIELD_TYPE:${at(3)}:10:version`]);
  assert.deepEqual(errs(await one(fence({ select: '"one"' }))), [`COMPONENT_FIELD_VALUE:${at(4)}:9:select`]);
  // Options: at least two; IDs follow the stable ID rule; duplicate keys are YAML errors.
  assert.deepEqual(errs(await one(fence({ options: '\n  a1: "Да"', correct: '"a1"' }))), [`COMPONENT_LIST_TOO_SHORT:${at(7)}:3:options`]);
  assert.deepEqual(codes(await one(fence({ options: '\n  1: "Да"\n  a2: "Нет"' }))), ['COMPONENT_ID_INVALID']);
  assert.deepEqual(codes(await one(fence({ options: '\n  а1: "Да"\n  a2: "Нет"' }))), ['COMPONENT_ID_INVALID'], 'a Cyrillic а is not an ID');
  assert.deepEqual(codes(await one(fence({ options: '\n  a1: "Да"\n  a1: "Нет"', correct: '"a1"' }))), ['YAML_DUPLICATE_KEY']);
  assert.deepEqual(errs(await one(fence({ options: '\n  a1: ""\n  a2: "Нет"' }))), [`COMPONENT_FIELD_EMPTY:${at(7)}:7:options.a1`]);
  assert.deepEqual(codes(await one(fence({ options: '"a1, a2"' }))), ['COMPONENT_FIELD_TYPE']);
  // Correct: valid references, no duplicates, single = exactly one, never empty.
  assert.deepEqual(errs(await one(fence({ correct: '"a3"' }))), [`COMPONENT_REFERENCE_UNKNOWN:${at(9)}:10:correct`]);
  assert.deepEqual(errs(await one(fence({ correct: '"a2, a2"' }))), [`COMPONENT_ID_DUPLICATE:${at(9)}:10:correct`]);
  assert.deepEqual(errs(await one(fence({ correct: '"a1, a2"' }))), [`COMPONENT_QUESTION_CORRECT_MULTIPLE:${at(9)}:10:correct`]);
  assert.deepEqual(errs(await one(fence({ correct: '""' }))), [`COMPONENT_FIELD_EMPTY:${at(9)}:10:correct`]);
  assert.deepEqual(errs(await one(fence({ correct: null }))), [`COMPONENT_FIELD_MISSING:${at(1)}:1:correct`]);
  assert.deepEqual(errs(await one(fence({ correct: '"a2; a1"' }))), [`COMPONENT_ID_INVALID:${at(9)}:10:correct`]);
  assert.deepEqual(errs(await one(fence({ select: '"multiple"', correct: '"a1, zz"' }))), [`COMPONENT_REFERENCE_UNKNOWN:${at(9)}:10:correct`]);
  // A translated or misspelt key is unknown, and the field it replaced is missing.
  const translated = await one(fence({ prompt: null, вопрос: '"Можно поливать?"' }));
  assert.deepEqual(codes(translated).sort(), ['COMPONENT_FIELD_MISSING', 'COMPONENT_FIELD_UNKNOWN']);
  assert.match(translated.diagnostics.find((d) => d.code === 'COMPONENT_FIELD_UNKNOWN').message, /Unknown field "вопрос" in question/);
  // Every failing page is not rendered.
  for (const bad of [{ version: '"2"' }, { correct: '"a3"' }]) assert.equal((await one(fence(bad))).body, null);
});

// Review 2026-10-26 (P2): a `correct` value of separators only is not empty as a string but names no
// ID. It must be a positioned content error (the page is not rendered), never an empty list that
// reaches the renderer and aborts the build.
test('validation: a correct value of separators only is COMPONENT_FIELD_EMPTY at correct, in both modes; the build does not throw', async () => {
  const at = (n) => FIRST + n;
  for (const select of ['"single"', '"multiple"']) {
    for (const value of ['","', '", ,"', '" ,\t, "', '"  "']) {
      const page = await one(fence({ select, correct: value }));
      assert.deepEqual(errs(page), [`COMPONENT_FIELD_EMPTY:${at(9)}:10:correct`], `${select} ${value}`);
      assert.equal(page.body, null, `${select} ${value}: not rendered`);
    }
  }
});

test('duplicate question IDs: an error on one page (both locations named); allowed across pages', async () => {
  const p = await one(`${fence()}\n\nТекст.\n\n${fence({ prompt: '"Копия"' })}`);
  const second = FIRST + 12 + 3 + 2; // 12 fence lines, blank/text/blank, then the second fence's `id:` line
  assert.deepEqual(errs(p), [`COMPONENT_ID_DUPLICATE:${second}:5:id`]);
  assert.equal(p.diagnostics[0].component, 'question');
  assert.match(p.diagnostics[0].message, new RegExp(`already used on this page by the question at line ${FIRST + 2}, column 5`));
  assert.equal(p.body, null);
  const pages = await site({ 'ru.md': { lang: 'ru', body: fence() }, 'ka.md': { lang: 'ka', body: fence({ prompt: '"კითხვა"' }) } });
  assert.deepEqual(errs(pages['ru.md']), []);
  assert.deepEqual(errs(pages['ka.md']), []);
});

test('safety: author text is text only (raw HTML escaped, sanitizer equality holds); the allow-list guards the new attributes', async () => {
  const p = await one(fence({ prompt: '"<script>alert(1)</script> & <b>x</b>"', options: '\n  a1: "<img src=x onerror=alert(1)>"\n  a2: "Нет"', explanation: '"```component\\nname: hero\\n```"' }));
  assert.deepEqual(errs(p), []);
  assert.doesNotMatch(p.body, /<script|<img|<b>/);
  assert.match(p.body, /&#x3C;script>alert\(1\)&#x3C;\/script> &#x26; &#x3C;b>x&#x3C;\/b>/);
  const tree = dom(p.body);
  let elements = 0;
  const walk = (node) => {
    if (node.type === 'element') {
      elements += 1;
      assert.ok(SANITIZE_SCHEMA.tagNames.includes(node.tagName), node.tagName);
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  assert.ok(elements > 10);
  // Values outside the allow-list are removed by the sanitizer (defence in depth).
  const hast = questionFenceHast({ id: 'q1', version: '1', select: 'single', prompt: 'P', options: [{ id: 'a1', text: 'A' }, { id: 'a2', text: 'B' }], correct: ['a2'], explanation: 'E' }, 'en', 'div');
  const root = { type: 'root', children: [hast] };
  assert.equal(serializeHast(sanitizeHast(root)), serializeHast(root), 'generated output passes unchanged');
  const tampered = structuredClone(root);
  tampered.children[0].properties.dataSelect = 'evil';
  tampered.children[0].properties.dataVersion = '2';
  tampered.children[0].properties.onClick = 'alert(1)';
  const form = tampered.children[0].children.find((c) => c.tagName === 'form');
  form.properties.dataCorrect = 'a1,"><x';
  const out = serializeHast(sanitizeHast(tampered));
  assert.doesNotMatch(out, /data-select|data-version|onclick|data-correct/);
  assert.ok(mdastToHast); // the renderer module is the one page.ts uses
});

test('frontends: a page with a fence question requires a frontend that declares question (check, code release)', async () => {
  const p = await one(fence());
  const OLD = { htmlContract: 1, components: { hero: { css: false, js: false }, accordion: { css: false, js: false }, lesson: { css: false, js: false } } };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-question-fence-desc-'));
  try {
    await mkdir(path.join(dir, 'components'), { recursive: true });
    await writeFile(path.join(dir, 'components', 'components.json'), JSON.stringify(OLD));
    const missing = await checkUsedComponents({ cwd: dir, pages: [p] });
    assert.deepEqual(missing.map((d) => [d.code, d.component]), [['CODE_COMPONENT_NOT_DECLARED', 'question']]);
    await writeFile(path.join(dir, 'components', 'components.json'), JSON.stringify({ ...OLD, components: { ...OLD.components, question: { css: false, js: true } } }));
    assert.deepEqual(await checkUsedComponents({ cwd: dir, pages: [p] }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const entries = [{ page_id: 'p', metadata: { components: p.components } }];
  assert.throws(() => assertComponentsDeclared(entries, OLD, 'cd_x'), (error) => error.code === 'INCOMPATIBLE_HTML_CONTRACT' && /question/.test(error.message));
});
