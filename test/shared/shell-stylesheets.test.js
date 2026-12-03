// Component stylesheet links in the page shell: which names (shellStylesheets)
// and where the origin shell puts them (composeReleasePage).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readDescriptor } from '../../dist/integration/release.js';
import { composeReleasePage } from '@foliwake/origin/server';
import { createMemoryStore } from '../../dist/store/memory.js';
import { renderPageShell } from '../../dist/server/html.js';
import { shellStylesheets } from '@foliwake/release-formats/descriptor';

const DESCRIPTOR = {
  htmlContract: 1,
  components: {
    hero: { css: true, js: false },
    accordion: { css: false, js: true },
    question: { css: true, js: true },
    'x"><b>': { css: true, js: false },
    Hero: { css: true, js: false },
    '../up': { css: true, js: false },
    '1st': { css: true, js: false },
  },
};

test('only used components declared with css: true, sorted, without duplicates', () => {
  assert.deepEqual(shellStylesheets(['question', 'hero', 'accordion', 'ghost', 'hero'], DESCRIPTOR), ['hero', 'question']);
  assert.deepEqual(shellStylesheets([], DESCRIPTOR), []);
  assert.deepEqual(shellStylesheets(undefined, DESCRIPTOR), []);
  assert.deepEqual(shellStylesheets(['constructor', 'toString'], DESCRIPTOR), [], 'inherited names are not declarations');
});

test('names outside the component name pattern are skipped, even when declared', () => {
  assert.deepEqual(shellStylesheets(['x"><b>', 'Hero', '../up', '1st', '', 'hero', 7, null], DESCRIPTOR), ['hero']);
});

test('a missing or malformed descriptor links nothing', () => {
  for (const descriptor of [null, undefined, 'x', 1, [], {}, { components: null }, { components: 'hero' }, { components: { hero: true } }, { components: { hero: { css: 'yes' } } }]) {
    assert.deepEqual(shellStylesheets(['hero'], descriptor), [], JSON.stringify(descriptor));
  }
});

const SHELL = { html_contract: 1, lang: 'en', metadata_fields: ['title', 'description'], stylesheets: ['styles/styles.css'], module_scripts: ['scripts/components.js'] };
const entry = (components) => ({ page_id: 'p', body: 'sha256:0', media: [], metadata: { title: 'T', description: null, components } });
const compose = (components, descriptor, codeBase = '/code/cd_1/') =>
  composeReleasePage({ entry: entry(components), codeBase, shell: SHELL, htmlContract: 1, body: Buffer.from('<p>x</p>'), env: 'live', descriptor });
const headLines = (html) => html.split('\n').filter((line) => /^<(link|script)\b/.test(line));

test('origin shell: component links follow the shell stylesheets and precede the module scripts', () => {
  assert.deepEqual(headLines(compose(['question', 'accordion', 'hero'], DESCRIPTOR)), [
    '<script type="importmap">{"imports":{"@foliwake/block-kit":"/code/cd_1/_foliwake/block-kit.js"}}</script>',
    '<link rel="stylesheet" href="/code/cd_1/styles/styles.css">',
    '<link rel="stylesheet" href="/code/cd_1/components/hero/hero.css" data-component-css="hero">',
    '<link rel="stylesheet" href="/code/cd_1/components/question/question.css" data-component-css="question">',
    '<script type="module" src="/code/cd_1/scripts/components.js"></script>',
  ]);
});

test('origin shell: the code base is escaped; an unsafe name gives no link', () => {
  const html = compose(['hero', 'x"><b>'], DESCRIPTOR, '/review/"&/');
  assert.deepEqual(headLines(html).filter((line) => line.includes('data-component-css')), [
    '<link rel="stylesheet" href="/review/&quot;&amp;/components/hero/hero.css" data-component-css="hero">',
  ]);
  assert.doesNotMatch(html, /<b>/);
});

test('origin shell: no descriptor or no components, no component links', () => {
  for (const html of [compose(['hero'], null), compose([], DESCRIPTOR), compose(undefined, DESCRIPTOR)]) {
    assert.doesNotMatch(html, /data-component-css/);
  }
  const withoutOption = composeReleasePage({ entry: entry(['hero']), codeBase: '/code/cd_1/', shell: SHELL, htmlContract: 1, body: Buffer.from(''), env: 'preview' });
  assert.doesNotMatch(withoutOption, /data-component-css/);
});

test('local shell: component links after styles.css, before the loader, escaped', () => {
  const html = renderPageShell({ page: { title: 'T', description: null, body: '' }, htmlContract: 2, componentCss: ['hero', 'x"><b>'] });
  assert.ok(html.includes(`  <link rel="stylesheet" href="/styles/styles.css">
  <link rel="stylesheet" href="/components/hero/hero.css" data-component-css="hero">
  <link rel="stylesheet" href="/components/x&quot;&gt;&lt;b&gt;/x&quot;&gt;&lt;b&gt;.css" data-component-css="x&quot;&gt;&lt;b&gt;">
  <script type="module" src="/scripts/components.js"></script>`), html);
  assert.doesNotMatch(renderPageShell({ page: { title: 'T', description: null, body: '' }, htmlContract: 2 }), /data-component-css/);
});

test('review route: the descriptor of the reviewed code release, or null when it names none', async () => {
  const store = createMemoryStore();
  await store.putCreateOnly('code/cd_1/components/components.json', Buffer.from(JSON.stringify(DESCRIPTOR)), 'application/json');
  const release = (cd) => ({ siteRelease: 'sr_1', sr: { code_release: 'cd_1' }, cr: { entries: {} }, cd });
  assert.deepEqual(await readDescriptor(store, release({ component_assets: 'components/components.json' })), DESCRIPTOR);
  assert.equal(await readDescriptor(store, release({})), null);
});
