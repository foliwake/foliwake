// Readable Markdown component blocks:
// opt-in with `authoring: blocks-v1`; `:::hero` equals the YAML hero byte for
// byte; `:::question` is a standalone card. Markers are CommonMark-aware:
// code, escapes, lists, quotes, lazy continuation and setext headings never
// turn into blocks, and every marker-like line that is not a marker is an
// error with its position. Pages without the opt-in are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSite } from '../../dist/content/index.js';
import { documentImageReferences } from '../../dist/content/page.js';
import { build, fixtureCwd, page } from './helpers.js';

const ROOT = fixtureCwd('authoring');
const expected = async (name) => (await readFile(path.join(ROOT, 'expected', name), 'utf8')).replace(/\n$/, '');
const cases = JSON.parse(await readFile(path.join(ROOT, 'expected', 'cases.json'), 'utf8'));
const errorsOf = (p) => p.diagnostics.filter((d) => d.severity === 'error').map((d) => ({ code: d.code, line: d.line, column: d.column, component: d.component, field: d.field }));

test('fixtures: hero block == YAML hero byte for byte; questions; non-opted-in page unchanged', async () => {
  const site = await build('authoring');
  for (const [source, entry] of Object.entries(cases.html)) {
    const p = page(site, source);
    assert.deepEqual(errorsOf(p), [], source);
    assert.equal(p.body, await expected(entry.expected), source);
  }
  assert.equal(page(site, 'hero-block.md').body, page(site, 'hero-yaml.md').body);
  for (const [source, components] of Object.entries(cases.components)) assert.deepEqual(page(site, source).components, components, source);
  for (const [source, images] of Object.entries(cases.images)) assert.deepEqual(page(site, source).images, images, source);
});

test('fixtures: every negative case reports exactly its diagnostic; nothing is rendered', async () => {
  const site = await build('authoring');
  for (const [source, wanted] of Object.entries(cases.errors)) {
    const p = page(site, source);
    assert.deepEqual(errorsOf(p), wanted, source);
    assert.equal(p.body, null, `${source} is not rendered`);
  }
});

test('discovery: lexical image references list exactly the images the renderer resolves', async () => {
  const site = await build('authoring');
  for (const source of Object.keys(cases.images)) {
    const text = await readFile(path.join(ROOT, 'content', source), 'utf8');
    const lexical = [...new Set(documentImageReferences(text).map((r) => path.posix.normalize(r.replace(/^\.\//, ''))))].sort();
    assert.deepEqual(lexical, page(site, source).images, source);
  }
  // Unselected pages (renderPages) list the same images without rendering.
  const unselected = await buildSite({ cwd: ROOT, renderPages: () => false });
  for (const source of Object.keys(cases.images)) assert.deepEqual(page(unselected, source).images, page(site, source).images, source);
});

// ---- one-page sites for edge cases -------------------------------------

const ROAD = path.join(ROOT, 'content', 'images', 'road.jpg');

async function one(body, { lang = null, optIn = true, descriptor = null } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-authoring-'));
  await mkdir(path.join(dir, 'content', 'images'), { recursive: true });
  await copyFile(ROAD, path.join(dir, 'content', 'images', 'road.jpg'));
  const front = ['---', 'id: p', 'path: /p', 'title: P', ...(lang ? [`lang: ${lang}`] : []), ...(optIn ? ['authoring: blocks-v1'] : []), '---'];
  await writeFile(path.join(dir, 'content', 'p.md'), `${front.join('\n')}\n# P\n\n${body}\n`);
  if (descriptor) {
    await mkdir(path.join(dir, 'components'), { recursive: true });
    await writeFile(path.join(dir, 'components', 'components.json'), JSON.stringify(descriptor));
  }
  try {
    const site = await buildSite({ cwd: dir });
    return { page: site.pages[0], dir };
  } finally {
    if (!descriptor) await rm(dir, { recursive: true, force: true });
  }
}
const FRONT_LINES = 8; // 6 front-matter lines (---, id, path, title, authoring, ---), `# P`, a blank line: body line 1 is file line 9
const lineOf = (n) => FRONT_LINES + n; // body line n (1-based) → file line
const errs = (p) => p.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code}:${d.line}:${d.column}`);

const QUESTION = ':::question\n\n## Q?\n\n- [ ] a\n- [x] b\n\n> Because.\n\n:::';

test('markers inside code stay code; escaped markers stay text; nothing becomes a block', async () => {
  const fenced = await one('```\n:::question\n:::\n```');
  assert.deepEqual(errs(fenced.page), []);
  assert.match(fenced.page.body, /<pre><code>:::question\n:::\n<\/code><\/pre>/);
  const indented = await one('    :::question\n    :::');
  assert.deepEqual(errs(indented.page), []);
  assert.match(indented.page.body, /<pre><code>:::question\n:::\n<\/code><\/pre>/);
  const escaped = await one('\\:::hero\n\nText.');
  assert.deepEqual(errs(escaped.page), []);
  assert.match(escaped.page.body, /<p>:::hero<\/p>/);
  const entity = await one('&#58;::hero\n\nText.');
  assert.deepEqual(errs(entity.page), []);
  assert.match(entity.page.body, /<p>:::hero<\/p>/);
});

test('markers in lists, quotes, lazy continuation, setext headings or indented: MARKDOWN_BLOCK_MARKER_MISPLACED', async () => {
  const list = await one('- :::question\n- x');
  assert.deepEqual(errs(list.page), [`MARKDOWN_BLOCK_MARKER_MISPLACED:${lineOf(1)}:3`]);
  const quote = await one('> :::hero\n> x');
  assert.deepEqual(errs(quote.page), [`MARKDOWN_BLOCK_MARKER_MISPLACED:${lineOf(1)}:3`]);
  const swallowed = await one(':::hero\n## T\n\nText\n:::');
  assert.deepEqual(errs(swallowed.page), [`MARKDOWN_BLOCK_UNCLOSED:${lineOf(1)}:1`, `MARKDOWN_BLOCK_MARKER_MISPLACED:${lineOf(5)}:1`]);
  const setext = await one(':::hero\n\n## T\n\n:::\n---');
  assert.ok(errs(setext.page).includes(`MARKDOWN_BLOCK_MARKER_MISPLACED:${lineOf(5)}:1`), errs(setext.page).join());
  const indented = await one('  :::hero\n\n## T\n\n:::');
  assert.ok(errs(indented.page).includes(`MARKDOWN_BLOCK_MARKER_MISPLACED:${lineOf(1)}:3`), errs(indented.page).join());
  for (const r of [list, quote, swallowed, setext, indented]) assert.equal(r.page.body, null);
});

test('marker grammar: extra tokens, ::::, unknown names, stray closer, nesting; CRLF and trailing spaces accepted', async () => {
  assert.deepEqual(errs((await one(':::hero{#x}\n\n## T\n\n:::')).page).slice(0, 1), [`MARKDOWN_BLOCK_MARKER_INVALID:${lineOf(1)}:1`]);
  assert.ok(errs((await one('::::hero\n\n## T\n\n:::')).page).includes(`MARKDOWN_BLOCK_MARKER_INVALID:${lineOf(1)}:1`));
  assert.deepEqual(errs((await one(':::accordion\n\n## T\n\n:::')).page), [`MARKDOWN_BLOCK_UNKNOWN:${lineOf(1)}:1`]);
  assert.deepEqual(errs((await one(':::lesson\n\n## T\n\n:::')).page), [`MARKDOWN_BLOCK_UNKNOWN:${lineOf(1)}:1`]);
  assert.deepEqual(errs((await one('Text.\n\n:::')).page), [`MARKDOWN_BLOCK_CLOSE_UNEXPECTED:${lineOf(3)}:1`]);
  const crlf = await one(':::hero  \r\n\r\n## T\r\n\r\n:::\t');
  assert.deepEqual(errs(crlf.page), []);
  assert.match(crlf.page.body, /data-component="hero"/);
});

test('missing closer never consumes the rest of the page; nested block is one diagnostic', async () => {
  const unclosed = await one(`${QUESTION.replace(/\n\n:::$/, '')}\n\nProse after.`);
  assert.deepEqual(errs(unclosed.page), [`MARKDOWN_BLOCK_UNCLOSED:${lineOf(1)}:1`]);
  assert.equal(unclosed.page.body, null);
  const nested = await one(`:::hero\n\n## T\n\n${QUESTION}\n\n:::`);
  assert.deepEqual(errs(nested.page), [`MARKDOWN_BLOCK_NESTED:${lineOf(5)}:1`]);
});

test('without the opt-in, :::, [x] and the rest stay literal Markdown (no change)', async () => {
  const off = await one(QUESTION, { optIn: false });
  assert.deepEqual(errs(off.page), []);
  assert.match(off.page.body, /<p>:::question<\/p>/);
  assert.match(off.page.body, /<li>\[x\] b<\/li>/);
  assert.deepEqual(off.page.components, []);
  const unknown = await one('Text.', { optIn: false });
  assert.doesNotMatch(unknown.page.body, /authoring/);
});

test('unknown authoring value is an error; the key never reaches the page result', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-authoring-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    await writeFile(path.join(dir, 'content', 'p.md'), '---\nid: p\npath: /p\ntitle: P\nauthoring: nope\n---\n# P\n');
    const p = (await buildSite({ cwd: dir })).pages[0];
    assert.deepEqual(errs(p), ['CONTENT_AUTHORING_UNKNOWN:5:12']);
    assert.equal(Object.hasOwn(p, 'authoring'), false);
    assert.equal((await one('Text.')).page.authoring, 'blocks-v1', 'contract 2 records the effective dialect');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fields are plain text: formatting, links, hard breaks, image titles, reference images → MARKDOWN_BLOCK_UNSUPPORTED at the node', async () => {
  const cases = [
    [':::hero\n\n## A *b* c\n\n:::', `${lineOf(3)}:6`],
    [':::hero\n\n## T\n\nSee [x](/x).\n\n:::', `${lineOf(5)}:5`],
    [':::hero\n\n## T\n\nA `code` b.\n\n:::', `${lineOf(5)}:3`],
    [':::hero\n\n## T\n\nA  \nb.\n\n:::', `${lineOf(5)}:2`],
    [':::hero\n\n## T\n\n![x](images/road.jpg "t")\n\n:::', `${lineOf(5)}:1`],
    [':::hero\n\n## T\n\n![x][r]\n\n[r]: images/road.jpg\n\n:::', `${lineOf(5)}:1`],
    [':::question\n\n## Q?\n\n- [ ] **a**\n- [x] b\n\n> Because.\n\n:::', `${lineOf(5)}:7`],
    [':::question\n\n## Q?\n\n- [ ] a\n- [x] b\n\n> Because *really*.\n\n:::', `${lineOf(8)}:11`],
  ];
  for (const [body, at] of cases) {
    const p = (await one(body)).page;
    const found = errs(p);
    assert.ok(found.some((e) => e === `MARKDOWN_BLOCK_UNSUPPORTED:${at}`), `${JSON.stringify(body)} → ${found.join(', ')}`);
    assert.equal(p.body, null);
  }
});

test('wrapped lines become one space (equal to a one-line value)', async () => {
  const wrapped = (await one(':::hero\n\n## T\n\nA long\ndescription.\n\n:::')).page;
  const single = (await one(':::hero\n\n## T\n\nA long description.\n\n:::')).page;
  assert.equal(wrapped.body, single.body);
});

test('question structure rules: ordered/loose/nested lists, markers, correct count, explanation required, order', async () => {
  const q = (list, tail = '\n\n> Because.') => `:::question\n\n## Q?\n\n${list}${tail}\n\n:::`;
  const expect = async (body, code) => {
    const p = (await one(body)).page;
    assert.ok(errs(p).some((e) => e.startsWith(`${code}:`)), `${code} for ${JSON.stringify(body)} → ${errs(p).join(', ')}`);
    assert.equal(p.body, null);
  };
  await expect(q('1. [ ] a\n2. [x] b'), 'MARKDOWN_BLOCK_UNEXPECTED');
  await expect(q('- [ ] a\n\n- [x] b'), 'MARKDOWN_BLOCK_UNEXPECTED');
  await expect(q('- [ ] a\n  - nested\n- [x] b'), 'MARKDOWN_BLOCK_UNEXPECTED');
  await expect(q('- a\n- [x] b'), 'COMPONENT_QUESTION_OPTION_MARKER');
  await expect(q('- \\[x] a\n- [ ] b'), 'COMPONENT_QUESTION_OPTION_MARKER');
  await expect(q('- [ ] a\n- [ ] b'), 'COMPONENT_QUESTION_CORRECT_MISSING');
  await expect(q('- [x] a\n- [X] b'), 'COMPONENT_QUESTION_CORRECT_MULTIPLE');
  await expect(q('- [x] a'), 'COMPONENT_LIST_TOO_SHORT');
  await expect(q('- [ ] a\n- [x] b', ''), 'COMPONENT_FIELD_MISSING');
  await expect(q('- [ ] a\n- [x] b', '\n\n> Because.\n\nAfter.'), 'MARKDOWN_BLOCK_UNEXPECTED');
  await expect(':::question\n\nNo heading.\n\n- [ ] a\n- [x] b\n\n> Why.\n\n:::', 'MARKDOWN_BLOCK_UNEXPECTED');
  await expect(':::question\n\n### Q?\n\n- [ ] a\n- [x] b\n\n> Why.\n\n:::', 'MARKDOWN_BLOCK_UNEXPECTED');
  await expect(':::question\n\n## Q?\n\n> Why.\n\n- [ ] a\n- [x] b\n\n:::', 'MARKDOWN_BLOCK_UNEXPECTED');
  // [X] counts as checked; one checked + one unchecked is fine.
  const ok = (await one(q('- [X] a\n- [ ] b'))).page;
  assert.deepEqual(errs(ok), []);
  assert.match(ok.body, /data-correct="1"/);
});

test('question language: page lang, else the shell language (en); unsupported language is an explicit error', async () => {
  const en = (await one(QUESTION)).page;
  assert.match(en.body, /<summary>Answer and explanation<\/summary>/);
  const ru = (await one(QUESTION, { lang: 'ru-RU' })).page;
  assert.match(ru.body, /<summary>Ответ и пояснения<\/summary>/);
  const de = (await one(QUESTION, { lang: 'de' })).page;
  assert.deepEqual(errs(de).map((e) => e.split(':')[0]), ['COMPONENT_QUESTION_LANGUAGE']);
  assert.equal(de.body, null);
});

test('two questions on one page are independent forms; prompt is a legend, not a heading', async () => {
  const p = (await one(`Intro.\n\n${QUESTION}\n\nBetween.\n\n${QUESTION}\n\nEnd.`)).page;
  assert.deepEqual(errs(p), []);
  assert.equal(p.body.match(/<form /g).length, 2);
  assert.equal(p.body.match(/<legend data-field="prompt">Q\?<\/legend>/g).length, 2);
  assert.doesNotMatch(p.body, /<h2[^>]*>Q\?/);
  assert.deepEqual(p.components, ['question']);
});

test('raw HTML and tables inside blocks are errors with their position', async () => {
  const html = (await one(':::hero\n\n## T\n\n<div>x</div>\n\n:::')).page;
  assert.deepEqual(errs(html), [`CONTENT_RAW_HTML:${lineOf(5)}:1`]);
  const table = (await one(':::hero\n\n## T\n\n| a | b |\n| - | - |\n\n:::')).page;
  assert.deepEqual(errs(table), [`MARKDOWN_BLOCK_UNSUPPORTED:${lineOf(5)}:1`]);
});

test('hero block title takes part in the heading outline like the YAML title', async () => {
  const skip = (await one(':::hero\n\n## T\n\n:::\n\n#### Too deep')).page;
  assert.ok(skip.diagnostics.some((d) => d.code === 'CONTENT_HEADING_SKIP' && d.line === lineOf(7)), skip.diagnostics.map((d) => d.code).join());
});
