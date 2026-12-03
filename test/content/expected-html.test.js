// §4.4 expected output, F01/F02/F03/F11, determinism and media mapping
// (images carry srcset/sizes/width/height).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HTML_CONTRACT } from '../../dist/content/index.js';
import { build, dom, page } from './helpers.js';

const F01_HTML = `<h1>Welcome</h1>
<p>This is an ordinary paragraph with <a href="/questions">a link</a>.</p>
<div data-component="hero" class="hero">
  <h2 data-field="title">Learn at your own pace</h2>
  <p data-field="description">Short lessons and clear explanations.</p>
  <img data-field="image" src="/media/images/road.jpg?w=960" srcset="/media/images/road.jpg?w=480 480w, /media/images/road.jpg?w=960 960w" sizes="(max-width: 68rem) 100vw, 68rem" width="960" height="400" alt="A road through the countryside" fetchpriority="high">
</div>`;

// The fixture image is 960×400: variants 480 and 960 (the original width).
const F01_MEDIA = [
  { source: 'images/road.jpg', url: '/media/images/road.jpg?w=480', width: 480 },
  { source: 'images/road.jpg', url: '/media/images/road.jpg?w=960', width: 960 },
];

const F02_HTML = `<h1>Questions</h1>
<div data-component="accordion" class="accordion">
  <div data-field="items">
    <details data-item>
      <summary data-field="title">Can I study offline?</summary>
      <p data-field="answer">The first version runs locally on your computer.</p>
    </details>
    <details data-item>
      <summary data-field="title">When are my edits published?</summary>
      <p data-field="answer">Only when you explicitly publish the page.</p>
    </details>
  </div>
</div>`;

const F11_HTML = `<h1>Help</h1>
<div data-component="hero" class="hero">
  <h2 data-field="title">We are here to help</h2>
</div>
<h2>Studying</h2>
<div data-component="accordion" class="accordion">
  <h2 data-field="title">Studying</h2>
  <div data-field="items">
    <details data-item>
      <summary data-field="title">Can I study offline?</summary>
      <p data-field="answer">Yes.</p>
    </details>
  </div>
</div>
<p>Prose between components stays prose.</p>
<div data-component="accordion" class="accordion">
  <div data-field="items">
    <details data-item>
      <summary data-field="title">Who can see drafts?</summary>
      <p data-field="answer">Only you, on your computer.</p>
    </details>
  </div>
</div>`;

test('valid demo site has three pages, sorted by source, and no diagnostics', async () => {
  const site = await build('site');
  assert.deepEqual(site.pages.map((p) => p.source), ['help.md', 'index.md', 'questions.md']);
  assert.deepEqual(site.diagnostics, []);
});

test('F01 body matches §4.4 as parsed DOM, with exact metadata', async () => {
  const site = await build('site');
  const f01 = page(site, 'index.md');
  assert.deepEqual(dom(f01.body), dom(F01_HTML));
  const { body, ...metadata } = f01;
  assert.equal(typeof body, 'string');
  assert.deepEqual(metadata, {
    htmlContract: 2,
    id: 'home',
    path: '/',
    title: 'Welcome',
    description: null,
    lang: null,
    source: 'index.md',
    file: 'content/index.md',
    components: ['hero'],
    siteBlocks: {},
    media: F01_MEDIA,
    images: ['images/road.jpg'],
    diagnostics: [],
  });
  // Attribute order is fixed (decisions §2), not only the parsed DOM.
  assert.match(
    f01.body,
    /<img data-field="image" src="\/media\/images\/road\.jpg\?w=960" srcset="\/media\/images\/road\.jpg\?w=480 480w, \/media\/images\/road\.jpg\?w=960 960w" sizes="\(max-width: 68rem\) 100vw, 68rem" width="960" height="400" alt="A road through the countryside" fetchpriority="high">/,
  );
  assert.deepEqual(Object.keys(f01), [
    'htmlContract', 'id', 'path', 'title', 'description', 'lang', 'source', 'file', 'components', 'siteBlocks', 'media', 'images', 'body', 'diagnostics',
  ]);
  assert.equal(HTML_CONTRACT, 2);
});

test('F02 body matches §4.4 as parsed DOM', async () => {
  const f02 = page(await build('site'), 'questions.md');
  assert.deepEqual(dom(f02.body), dom(F02_HTML));
  assert.deepEqual(f02.components, ['accordion']);
  assert.deepEqual(f02.media, []);
  assert.equal(f02.description, null);
  assert.deepEqual(f02.diagnostics, []);
});

test('F11 hero + two accordions; prose between components stays prose', async () => {
  const f11 = page(await build('site'), 'help.md');
  assert.deepEqual(dom(f11.body), dom(F11_HTML));
  assert.deepEqual(f11.components, ['hero', 'accordion']);
  assert.deepEqual(f11.diagnostics, []); // h1, h2 (hero), h2, h2 is a valid sequence
  assert.equal((f11.body.match(/<div data-component/g) ?? []).length, 3);
  assert.doesNotMatch(f11.body, /<img/);
});

test('F03 reordered fields give a byte-identical body to F01', async () => {
  const [site, f03] = await Promise.all([build('site'), build('f03')]);
  assert.equal(page(f03, 'index.md').body, page(site, 'index.md').body);
});

test('repeated generation is byte-identical', async () => {
  const first = await build('site');
  const second = await build('site');
  assert.equal(JSON.stringify(second), JSON.stringify(first));
  for (const p of first.pages) assert.equal(page(second, p.source).body, p.body);
});

function stubProvider(calls) {
  return {
    async describe(source) {
      calls.push(source);
      const ext = source.split('.').pop();
      return {
        ok: true,
        width: 1200,
        height: 600,
        src: `/media/0123abcd-1200.${ext}`,
        srcset: [
          { width: 480, url: `/media/0123abcd-480.${ext}` },
          { width: 1200, url: `/media/0123abcd-1200.${ext}` },
        ],
      };
    },
  };
}

test('injected media provider is used for src/srcset/width/height and media[], deterministically', async () => {
  const calls = [];
  const a = await build('site', { media: stubProvider(calls) });
  const b = await build('site', { media: stubProvider([]) });
  const f01 = page(a, 'index.md');
  assert.deepEqual(f01.media, [
    { source: 'images/road.jpg', url: '/media/0123abcd-480.jpg', width: 480 },
    { source: 'images/road.jpg', url: '/media/0123abcd-1200.jpg', width: 1200 },
  ]);
  assert.match(
    f01.body,
    /<img data-field="image" src="\/media\/0123abcd-1200\.jpg" srcset="\/media\/0123abcd-480\.jpg 480w, \/media\/0123abcd-1200\.jpg 1200w" sizes="\(max-width: 68rem\) 100vw, 68rem" width="1200" height="600" alt="A road through the countryside" fetchpriority="high">/,
  );
  assert.equal(page(b, 'index.md').body, f01.body);
  assert.deepEqual(calls, ['images/road.jpg'], 'described once per page and source');
  assert.notEqual(f01.body, page(await build('site'), 'index.md').body);
});

test('buildSite rejects a media option that is not a provider', async () => {
  await assert.rejects(build('site', { media: {} }), TypeError);
});

test('optional fields that are absent emit no element (F11 hero, second accordion)', async () => {
  const f11 = page(await build('site'), 'help.md');
  const tree = dom(f11.body);
  const sections = tree.children.filter((n) => n.tagName === 'div');
  assert.deepEqual(sections[0].children.map((c) => c.properties.dataField), ['title']);
  assert.deepEqual(sections[2].children.map((c) => c.properties.dataField), ['items']);
});
