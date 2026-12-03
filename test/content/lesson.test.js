// The lesson component (content-components.md §4.5): expected HTML,
// validation diagnostics, Markdown subset and HTML safety.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fromHtml } from 'hast-util-from-html';
import { toHtml } from 'hast-util-to-html';
import { buildSite } from '../../dist/content/index.js';
import { SANITIZE_SCHEMA, sanitizeHast } from '../../dist/content/render.js';
import { build, dom, fixtureCwd, keys, page, walkElements } from './helpers.js';

const IMG =
  'src="/media/images/road.jpg?w=960" srcset="/media/images/road.jpg?w=480 480w, /media/images/road.jpg?w=960 960w" ' +
  'sizes="(max-width: 68rem) 100vw, 68rem" width="960" height="400"';

const LESSON_HTML = `<h1>Lesson</h1>
<div data-component="lesson" class="lesson" data-lesson-id="demo-lesson">
  <ol data-field="steps">
    <li data-item data-step-id="S-intro">
      <h2 data-field="title">First step</h2>
      <div data-field="body">
        <p>Text with <em>emphasis</em>, <strong>strong</strong> and <a href="/other">a link</a>.</p>
        <ul>
          <li>one</li>
          <li>two</li>
        </ul>
        <p><strong>Lead</strong><br>
Next line.</p>
      </div>
      <img data-field="image" ${IMG} alt="A road" fetchpriority="high">
    </li>
    <li data-item data-step-id="S-check">
      <h2 data-field="title">Second step</h2>
      <div data-field="body"><p>Read the question.</p></div>
      <form data-field="question" data-question-id="q-check" data-correct="b" method="dialog">
        <fieldset>
          <legend data-field="prompt">Which one?</legend>
          <p data-field="setup">The situation.</p>
          <div data-field="options">
            <label data-item data-option-id="a"><input type="radio" name="answer" value="a"> <span data-field="text">Wrong answer</span></label>
            <label data-item data-option-id="b"><input type="radio" name="answer" value="b"> <span data-field="text">Right answer</span></label>
          </div>
        </fieldset>
        <details data-field="explanation">
          <summary>Ответ и пояснения</summary>
          <p data-field="answer">Верный ответ: <strong>Right answer</strong></p>
          <p data-field="feedback">Shared explanation.</p>
          <dl data-field="option-feedback">
            <dt data-option-id="a">Wrong answer</dt>
            <dd>Why it is wrong.</dd>
          </dl>
        </details>
      </form>
    </li>
  </ol>
</div>`;

test('lesson body matches the §4.5 expected HTML as parsed DOM, with metadata', async () => {
  const site = await build('lesson');
  assert.deepEqual(site.diagnostics, []);
  const lesson = page(site, 'lesson.md');
  assert.deepEqual(dom(lesson.body), dom(LESSON_HTML));
  assert.deepEqual(lesson.components, ['lesson']);
  assert.deepEqual(lesson.images, ['images/road.jpg']);
  assert.deepEqual(lesson.media.map((m) => m.url), ['/media/images/road.jpg?w=480', '/media/images/road.jpg?w=960']);
});

test('lesson output is byte-deterministic', async () => {
  const first = page(await build('lesson'), 'lesson.md').body;
  const second = page(await build('lesson'), 'lesson.md').body;
  assert.equal(first, second);
});

test('a question without setup or option feedback emits no empty elements', async () => {
  const other = page(await build('lesson'), 'other.md');
  const tree = dom(other.body);
  const fields = [];
  walkElements(tree, (node) => node.properties.dataField && fields.push(node.properties.dataField));
  assert.ok(!fields.includes('setup'));
  assert.ok(!fields.includes('option-feedback'));
  assert.ok(!fields.includes('image'));
  assert.deepEqual(other.components, ['lesson', 'accordion']);
});

test('lesson structure: fields sit in their owner; IDs and controls are generated only from validated values', async () => {
  const lesson = page(await build('lesson'), 'lesson.md');
  const section = dom(lesson.body).children.find((n) => n.tagName === 'div');
  const elementChildren = (node) => node.children.filter((c) => c.type === 'element');
  const [steps] = elementChildren(section);
  assert.equal(steps.properties.dataField, 'steps');
  for (const step of elementChildren(steps)) {
    assert.equal(step.tagName, 'li');
    assert.notEqual(step.properties.dataItem, undefined);
    for (const child of elementChildren(step)) assert.ok(child.properties.dataField, `step child <${child.tagName}> has a data-field`);
  }
  const form = elementChildren(elementChildren(steps)[1]).find((n) => n.tagName === 'form');
  const [fieldset, explanation] = elementChildren(form);
  assert.equal(fieldset.tagName, 'fieldset');
  assert.deepEqual(elementChildren(fieldset).map((n) => n.properties.dataField), ['prompt', 'setup', 'options']);
  assert.equal(explanation.properties.dataField, 'explanation');
  // Radios: one group per question form, values are the option IDs.
  const radios = [];
  walkElements(form, (node) => node.tagName === 'input' && radios.push(node.properties));
  assert.deepEqual(radios, [
    { type: 'radio', name: 'answer', value: 'a' },
    { type: 'radio', name: 'answer', value: 'b' },
  ]);
});

test('step titles join the heading sequence as h2', async () => {
  const site = await build('lesson');
  for (const p of site.pages) assert.ok(!p.diagnostics.some((d) => d.code === 'CONTENT_HEADING_SKIP'), p.source);
});

test('hostile author text in lesson fields stays text', async () => {
  const unsafe = page(await build('lesson'), 'unsafe.md');
  assert.deepEqual(unsafe.diagnostics, []);
  const tree = fromHtml(unsafe.body, { fragment: true });
  const tags = new Set();
  const attributes = new Set();
  walkElements(tree, (node) => {
    tags.add(node.tagName);
    for (const key of Object.keys(node.properties)) attributes.add(key);
  });
  assert.ok(!tags.has('script') && !tags.has('img') && !tags.has('b') && !tags.has('a'));
  assert.ok(!attributes.has('onError') && !attributes.has('onerror'));
  const text = (selector) => {
    let found = null;
    walkElements(tree, (node) => {
      if (found === null && node.properties.dataField === selector) found = node;
    });
    return found;
  };
  const textOf = (node) => (node.type === 'text' ? node.value : (node.children ?? []).map(textOf).join(''));
  assert.equal(textOf(text('title')), '<script>alert(1)</script>');
  assert.equal(textOf(text('prompt')), '" onerror="alert(1)');
  assert.equal(textOf(text('setup')), '**not bold** [x](javascript:alert(1))');
  assert.equal(textOf(text('body')), '<b>escaped</b> text');
  assert.match(textOf(text('option-feedback')), /<\/dd><script>x<\/script>/);
});

test('sanitizer invariant holds for lesson bodies; only lesson attributes are added', async () => {
  const site = await build('lesson');
  for (const p of site.pages) {
    const tree = fromHtml(p.body, { fragment: true });
    assert.equal(toHtml(sanitizeHast(tree)), toHtml(tree), p.source);
  }
  // Narrow allowlist: radios only, the dialog method only, source-ID values only.
  const hostile = fromHtml(
    '<form method="post" action="/x" data-question-id="q 1"><input type="text" name="answer" value="x" onclick="y">' +
      '<input type="radio" name="other" value="a"><label for="x" data-option-id="ok">l</label>' +
      '<button>go</button><select><option>o</option></select><textarea></textarea></form>',
    { fragment: true },
  );
  const html = toHtml(sanitizeHast(hostile));
  assert.doesNotMatch(html, /post|action|onclick|for=|button|select|textarea|q 1|type="text"|name="other"/);
  assert.match(html, /data-option-id="ok"/);
  assert.ok(!SANITIZE_SCHEMA.tagNames.includes('button'));
});

test('invalid lessons report exact diagnostics with positions and fixes', async () => {
  const site = await build('lesson-invalid');
  assert.deepEqual(keys(site.diagnostics), [
    'content/bad-reference.md:24:16 COMPONENT_REFERENCE_UNKNOWN',
    'content/duplicate-ids.md:22:15 COMPONENT_ID_DUPLICATE',
    'content/duplicate-ids.md:26:9 COMPONENT_ID_DUPLICATE',
    'content/duplicate-ids.md:30:11 COMPONENT_ID_DUPLICATE',
    'content/empty-values.md:14:12 COMPONENT_FIELD_EMPTY',
    'content/empty-values.md:15:11 COMPONENT_FIELD_EMPTY',
    'content/empty-values.md:18:7 COMPONENT_FIELD_MISSING',
    'content/images.md:17:12 CONTENT_IMAGE_NOT_FOUND',
    'content/images.md:23:12 CONTENT_IMAGE_PATH',
    'content/images.md:29:12 CONTENT_IMAGE_OUTSIDE_ROOT',
    'content/images.md:35:7 COMPONENT_FIELD_MISSING',
    'content/indent-indicator.md:16:7 COMPONENT_MARKDOWN_UNSUPPORTED',
    'content/indent-indicator.md:18:9 CONTENT_RAW_HTML',
    'content/indent-indicator.md:18:15 CONTENT_RAW_HTML',
    'content/indent-indicator.md:22:9 CONTENT_RAW_HTML',
    'content/indent-indicator.md:22:13 CONTENT_RAW_HTML',
    'content/invalid-ids.md:11:11 COMPONENT_ID_INVALID',
    'content/invalid-ids.md:13:9 COMPONENT_ID_INVALID',
    'content/markdown.md:18:7 COMPONENT_MARKDOWN_UNSUPPORTED',
    'content/markdown.md:20:7 COMPONENT_MARKDOWN_UNSUPPORTED',
    'content/markdown.md:22:7 CONTENT_RAW_HTML',
    'content/markdown.md:22:13 CONTENT_RAW_HTML',
    'content/markdown.md:24:7 CONTENT_URL_SCHEME',
    'content/markdown.md:26:7 COMPONENT_MARKDOWN_UNSUPPORTED',
    'content/no-steps.md:12:8 COMPONENT_LIST_EMPTY',
    'content/one-option.md:20:9 COMPONENT_LIST_TOO_SHORT',
    'content/unknown-field.md:13:5 COMPONENT_FIELD_MISSING',
    'content/unknown-field.md:14:5 COMPONENT_FIELD_UNKNOWN',
    'content/unknown-field.md:22:11 COMPONENT_FIELD_UNKNOWN',
    'content/wrong-types.md:11:11 COMPONENT_FIELD_TYPE',
    'content/wrong-types.md:19:16 COMPONENT_FIELD_TYPE',
    'content/wrong-types.md:22:5 COMPONENT_FIELD_TYPE',
  ]);
  for (const d of site.diagnostics) {
    assert.equal(d.severity, 'error', `${d.file} ${d.code}`);
    assert.equal(d.component, 'lesson');
    assert.ok(d.field, `${d.code} has a field`);
    assert.ok(d.fix, `${d.code} has a fix`);
  }
  // No invalid lesson renders a body.
  for (const p of site.pages) assert.equal(p.body, null, p.source);

  const byCode = (code, file) => site.diagnostics.find((d) => d.code === code && d.file === `content/${file}`);
  assert.equal(byCode('COMPONENT_REFERENCE_UNKNOWN', 'bad-reference.md').field, 'steps[0].question.correct');
  assert.match(byCode('COMPONENT_REFERENCE_UNKNOWN', 'bad-reference.md').fix, /o1, o2/);
  assert.match(byCode('COMPONENT_FIELD_UNKNOWN', 'unknown-field.md').fix, /Did you mean "title"\?/);
  assert.equal(byCode('COMPONENT_LIST_TOO_SHORT', 'one-option.md').field, 'steps[0].question.options');
  assert.equal(byCode('CONTENT_URL_SCHEME', 'markdown.md').field, 'steps[0].body');
});

test('Markdown positions in body follow the YAML indentation, including explicit indicators (|2, |-2)', async () => {
  const site = await build('lesson-invalid');
  const source = await readFile(path.join(fixtureCwd('lesson-invalid'), 'content/indent-indicator.md'), 'utf8');
  const lines = source.split('\n');
  for (const d of site.diagnostics.filter((x) => x.file === 'content/indent-indicator.md' && x.code === 'CONTENT_RAW_HTML')) {
    assert.equal(lines[d.line - 1][d.column - 1], '<', `${d.line}:${d.column} points at the tag`);
  }
  for (const name of ['markdown.md']) {
    const text = (await readFile(path.join(fixtureCwd('lesson-invalid'), `content/${name}`), 'utf8')).split('\n');
    for (const d of site.diagnostics.filter((x) => x.file === `content/${name}` && x.code === 'CONTENT_RAW_HTML')) {
      assert.equal(text[d.line - 1][d.column - 1], '<', `${name} ${d.line}:${d.column}`);
    }
  }
});

test('front matter lang: a language tag is kept; anything else is CONTENT_LANG_INVALID', async () => {
  const lesson = page(await build('lesson'), 'lesson.md');
  assert.equal(lesson.lang, 'ru');
  assert.equal(page(await build('lesson'), 'other.md').lang, null);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-lang-'));
  try {
    await mkdir(path.join(dir, 'content'));
    await writeFile(path.join(dir, 'content', 'a.md'), '---\nid: a\npath: /a\ntitle: A\nlang: Russian\n---\n\n# A\n');
    const site = await buildSite({ cwd: dir });
    assert.deepEqual(keys(site.diagnostics), ['content/a.md:5:7 CONTENT_LANG_INVALID']);
    assert.match(site.diagnostics[0].fix, /lang: ru/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unselected lesson page still lists its images lexically (publication index)', async () => {
  const site = await buildSite({ cwd: fixtureCwd('lesson'), renderPages: ({ id }) => id !== 'lesson' });
  const lesson = page(site, 'lesson.md');
  assert.equal(lesson.body, null);
  assert.deepEqual(lesson.images, ['images/road.jpg']);
});
