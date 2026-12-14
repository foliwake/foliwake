// HTML compatibility of the fence-form question change (content-components.md
// §4.6, "HTML-contract decision"): the content generator at this checkout
// renders every existing content fixture (hero, accordion, lesson, the
// `:::question` block, Markdown, links, images, diagnostics) exactly as e7cd995
// did — body bytes, components and diagnostic positions — and the sanitizer
// allow-list only grew. Golden: test/fixtures/compat-e7cd995-html/golden.json,
// recorded from a build of e7cd995 with tools/compat/make-html-golden.mjs.
// The two deliberate behaviour changes are asserted on their own below. The pages are rendered
// with `media.loading: eager` (tools/compat/make-html-golden.mjs collect): the old bytes.
// The golden was rendered for HTML contract 1, whose block root was `<section data-component>`;
// contract 2 differs only by that root, `<div data-component>` (no page of the golden has sections).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildSite } from '../../dist/content/index.js';
import { SANITIZE_SCHEMA } from '../../dist/content/render.js';
import { SOURCE_ID_PATTERN } from '../../dist/content/schemas.js';
import { collect, serializeSchema } from '../../tools/compat/make-html-golden.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const golden = JSON.parse(await readFile(path.join(REPO, 'test/fixtures/compat-e7cd995-html/golden.json'), 'utf8'));
// Pages whose input changes while other tests run: test/content/images.test.js creates the
// symlink f10/content/images/… only for its own duration, so f10/symlink.md reports
// CONTENT_IMAGE_NOT_FOUND or CONTENT_IMAGE_OUTSIDE_ROOT depending on timing. images.test.js
// asserts that page itself.
const VOLATILE = new Set(['f10/symlink.md']);
// Pages whose result changed on purpose; each is asserted in its own test below.
const DELIBERATE = new Set(['f14/unknown-key.md']);

// A contract 1 body with the contract 2 block root: every <section> of the golden is a block root.
function withDivRoots(body) {
  if (body === null) return null;
  return body.replaceAll('<section ', '<div ').replaceAll('</section>', '</div>');
}

// The contract 1 allow-list with its block root rules on `div`, where contract 2 has them.
function withDivRootRules(attributes) {
  const { section = [], ...rest } = attributes;
  return { ...rest, div: [...(rest.div ?? []), ...section] };
}

test('every existing fixture page renders byte for byte as at e7cd995 (bodies, components, diagnostics)', async () => {
  const current = await collect(REPO);
  assert.equal(current.htmlContract, 2);
  assert.equal(golden.htmlContract, 1);
  assert.deepEqual(Object.keys(current.fixtures).sort(), Object.keys(golden.fixtures).sort());
  let pages = 0;
  let bodies = 0;
  for (const [fixture, recorded] of Object.entries(golden.fixtures)) {
    assert.deepEqual(Object.keys(current.fixtures[fixture]).sort(), Object.keys(recorded).sort(), fixture);
    for (const [source, page] of Object.entries(recorded)) {
      if (VOLATILE.has(`${fixture}/${source}`) || DELIBERATE.has(`${fixture}/${source}`)) continue;
      const now = current.fixtures[fixture][source];
      assert.strictEqual(now.body, withDivRoots(page.body), `${fixture}/${source}: body bytes`);
      assert.deepEqual(now.components, page.components, `${fixture}/${source}: components`);
      assert.deepEqual(now.diagnostics, page.diagnostics, `${fixture}/${source}: diagnostics`);
      pages += 1;
      if (page.body !== null) bodies += 1;
    }
  }
  // The golden covers every component family and the block question.
  const all = Object.values(golden.fixtures).flatMap((f) => Object.values(f));
  for (const marker of ['data-component="hero"', 'data-component="accordion"', 'data-component="lesson"', 'data-component="question"']) {
    assert.ok(all.some((p) => p.body?.includes(marker)), `golden contains ${marker}`);
  }
  assert.ok(pages >= 120 && bodies >= 40, `${pages} pages, ${bodies} rendered`);
});

// The player addresses the sanitizer allows on an embed root (§4.9), as reviewed: pinned here, not read from the
// code, so a wider pattern fails this test instead of changing both sides.
const EMBED_SRC_REVIEWED = [
  String.raw`^https:\/\/(?:www\.youtube-nocookie\.com\/embed\/(?!videoseries\?|live_stream\?)[A-Za-z0-9_-]{11}`,
  String.raw`\?autoplay=1(?:&start=\d{1,6})?`,
  String.raw`|player\.vimeo\.com\/video\/[1-9]\d{0,11}\?(?:h=[0-9a-f]{6,20}&)?dnt=1&autoplay=1(?:#t=\d{1,6}s)?)$`,
].join('');

// Every (element, attribute) the old schema allowed is still allowed with at
// least the same values; the differences are exactly the listed additions.
test('the sanitizer allow-list is a strict superset of e7cd995: only the listed, additive entries', () => {
  const before = { ...golden.sanitizer, attributes: withDivRootRules(golden.sanitizer.attributes) };
  const after = serializeSchema(SANITIZE_SCHEMA);
  assert.equal(after.attributes.section, undefined, 'no block root rules on <section>');
  for (const key of Object.keys(before)) if (key !== 'attributes' && key !== 'tagNames') assert.deepEqual(after[key], before[key], key);
  // Elements: the old list unchanged and in order, then only the GFM table elements (content-components.md §3.6).
  assert.deepEqual(after.tagNames, [...before.tagNames, 'table', 'thead', 'tbody', 'tr', 'th', 'td']);
  const rules = (list) => new Map(list.map((rule) => (Array.isArray(rule) ? [rule[0], rule.slice(1)] : [rule, null])));
  const added = [];
  const widened = [];
  for (const [tag, list] of Object.entries(after.attributes)) {
    const old = rules(before.attributes[tag] ?? []);
    for (const [name, values] of rules(list)) {
      if (!old.has(name)) {
        added.push(`${tag}[${name}]=${JSON.stringify(values)}`);
        continue;
      }
      const was = old.get(name);
      if (JSON.stringify(was) === JSON.stringify(values)) continue;
      // Same name, other values: every old value is still there (strings), or
      // a pattern was replaced (checked below).
      const strings = (v) => (v ?? []).filter((x) => typeof x === 'string');
      for (const value of strings(was)) assert.ok(strings(values).includes(value), `${tag}[${name}] keeps ${value}`);
      widened.push(`${tag}[${name}]`);
    }
  }
  for (const [tag, list] of Object.entries(before.attributes)) assert.ok(after.attributes[tag], `${tag} is still allowed`), assert.ok(list.length <= after.attributes[tag].length);
  assert.deepEqual(added.sort(), [
    // Embed (§4.9): the player address the engine built (listed services only), the service and the shape.
    `div[dataEmbedSrc]=${JSON.stringify([{ re: EMBED_SRC_REVIEWED }])}`,
    'div[dataProvider]=["youtube","vimeo"]',
    // Fence question attributes on the block root (§4.6), and the GFM table scroll container (§3.6, tables.ts tableHast).
    'div[dataQuestionId]=[{"re":"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"}]',
    'div[dataRatio]=["16/9","4/3","1/1","9/16"]',
    'div[dataSelect]=["single","multiple"]',
    'div[dataTable]=null',
    'div[dataVersion]=["1"]',
    // Loading attributes (site setting `media.loading`, render.ts applyImageLoading): fixed values only.
    'img[decoding]=["async"]',
    'img[fetchPriority]=["high"]',
    'img[loading]=["lazy"]',
    // GFM tables: the column alignment and the column header scope.
    'td[dataAlign]=["left","center","right"]',
    'th[dataAlign]=["left","center","right"]',
    'th[scope]=["col"]',
  ]);
  assert.deepEqual(widened.sort(), ['div[className]', 'div[dataComponent]', 'form[dataCorrect]', 'input[type]']);
  // The block root names: the old ones plus the `embed` component (§4.9), nothing else.
  for (const name of ['className', 'dataComponent']) {
    const values = (list) => list.find((rule) => Array.isArray(rule) && rule[0] === name).slice(1);
    const old = values(before.attributes.div);
    assert.deepEqual(values(after.attributes.div).filter((value) => !old.includes(value)), ['embed'], name);
  }
  assert.deepEqual(after.attributes.input.find((r) => r[0] === 'type'), ['type', 'radio', 'checkbox']);
  // form[data-correct]: the source-ID pattern became "one or more source IDs
  // separated by single spaces" — every value the old pattern accepted still matches.
  const oldPattern = new RegExp(before.attributes.form.find((r) => r[0] === 'dataCorrect')[1].re);
  const newPattern = new RegExp(after.attributes.form.find((r) => r[0] === 'dataCorrect')[1].re);
  assert.equal(oldPattern.source, SOURCE_ID_PATTERN.source);
  const id = SOURCE_ID_PATTERN.source.slice(1, -1);
  assert.equal(newPattern.source, `^${id}(?: ${id})*$`, 'structurally a superset: the old pattern is its first alternative');
  for (const value of ['1', '2', 'b', 'a2', 'T-readiness', 'regulation_hierarchy', 'x'.repeat(64)]) assert.ok(oldPattern.test(value) && newPattern.test(value), value);
  for (const value of ['a1 a3', 'a1 a2 a3']) assert.ok(newPattern.test(value), value);
  for (const value of ['', ' a1', 'a1  a2', 'a1,a2', 'a1 ', '<x>', '-a']) assert.ok(!newPattern.test(value), `rejects ${JSON.stringify(value)}`);
});

// The deliberate changes, each with its reason (handoff §"Decisions").
test('deliberate changes: a fence `name: question` is now a component; a Georgian :::question now renders', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-compat-question-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    const front = (id, extra = []) => ['---', `id: ${id}`, `path: /${id}`, `title: ${id}`, ...extra, '---', `# ${id}`, ''].join('\n');
    await writeFile(path.join(dir, 'content', 'fence.md'), `${front('fence', ['lang: ru'])}\n\`\`\`component\nname: question\nid: q1\nversion: "1"\nselect: single\nprompt: P?\noptions:\n  a1: A\n  a2: B\ncorrect: a2\nexplanation: E.\n\`\`\`\n`);
    await writeFile(path.join(dir, 'content', 'ka.md'), `${front('ka', ['lang: ka', 'authoring: blocks-v1'])}\n:::question\n\n## კითხვა?\n\n- [ ] ა\n- [x] ბ\n\n> იმიტომ.\n\n:::\n`);
    const site = await buildSite({ cwd: dir });
    const fence = site.pages.find((p) => p.source === 'fence.md');
    const ka = site.pages.find((p) => p.source === 'ka.md');
    // e7cd995: COMPONENT_NAME_UNKNOWN (question was block-only); now: the fence form (§4.6).
    assert.deepEqual(fence.diagnostics, []);
    assert.deepEqual(fence.components, ['question']);
    assert.match(fence.body, /<div data-component="question" class="question" data-question-id="q1" data-select="single" data-version="1">/);
    // e7cd995: COMPONENT_QUESTION_LANGUAGE (ru/en only); now: `ka` fallback text, pending native-speaker review.
    assert.deepEqual(ka.diagnostics, []);
    assert.match(ka.body, /<summary>პასუხი და განმარტება<\/summary>/);
    assert.match(ka.body, /<form data-field="question" data-correct="2" method="dialog">/, 'the block form keeps its positional keys');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Open front matter keys (content-components.md §2.2 "Page fields", 2026-11-14): at e7cd995 the
// lower-case key `slug: x` was CONTENT_FRONT_MATTER_FIELD_UNKNOWN and the page was not rendered;
// now it is a page field and the page renders. A key that is not a field name is still refused.
test('deliberate change: an unknown lower-case front matter key is a page field', async () => {
  const site = await buildSite({ cwd: path.join(REPO, 'test/fixtures/content/f14') });
  const page = site.pages.find((p) => p.source === 'unknown-key.md');
  const recorded = golden.fixtures.f14['unknown-key.md'];
  assert.deepEqual(recorded.diagnostics.map((d) => [d.code, d.field]), [['CONTENT_FRONT_MATTER_FIELD_UNKNOWN', 'slug']]);
  assert.equal(recorded.body, null);
  assert.deepEqual(page.diagnostics, []);
  assert.deepEqual(page.fields, { slug: 'x' });
  assert.equal(page.body, '<h1>T</h1>');
});
