// /_dev/blocks and /_foliwake/blocks in `foliwake dev` (src/server/dev-blocks.ts):
// local mode and `--remote` mode (both from the working directory, never fetched),
// the examples inside the local page shell, problems next to the example, and
// reloads after an example changes with --watch.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';

import { isCodeFile } from '../../dist/server/code-watcher.js';
import { createRemoteDevServer } from '../../dist/server/remote-dev.js';
import { startDevServer } from '../../dist/server/server.js';
import { starterSite } from './helpers.js';

const BROKEN = '<!-- example: Fine -->\n\n:::note\n\nOK.\n\n:::\n\n<!-- example: Broken <one> -->\n\n:::note\n\n### Only a title\n\n:::\n';

async function page(origin, pathname) {
  const response = await fetch(origin + pathname);
  return { status: response.status, type: response.headers.get('content-type'), html: await response.text() };
}

describe('dev server', () => {
  let site;
  let server;
  let origin;
  before(async () => {
    site = await starterSite();
    server = await startDevServer({ cwd: site.cwd, port: 0, log: () => {}, liveReload: { debounceMs: 50, codePollingIntervalMs: 100, polling: true } });
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await server?.stopped;
    await site?.remove();
  });

  test('/_dev/blocks: the navigator lists every block and its examples, and mounts none of them', async () => {
    const { status, type, html } = await page(origin, '/_dev/blocks');
    assert.equal(status, 200);
    assert.equal(type, 'text/html; charset=utf-8');
    assert.match(html, /<nav class="fwn-side" id="fwn-side" aria-label="Blocks">/);
    assert.match(html, /<input type="search" class="fwn-filter" id="fwn-filter"[^>]*aria-label="Filter blocks and examples"/);
    assert.match(html, /3 block\(s\), 6 example\(s\), 0 error\(s\)/);
    // alphabetical by label, each with its examples as #block-<name>/<example> links
    const order = [...html.matchAll(/<li data-block="([a-z-]+)"/g)].map((m) => m[1]);
    assert.deepEqual(order, ['note', 'quiz', 'steps']);
    for (const name of ['note', 'quiz', 'steps']) assert.match(html, new RegExp(`<a href="#block-${name}" data-nav>`));
    const examples = [...html.matchAll(/<a href="#block-([a-z-]+)\/([a-z0-9-]+)">/g)].map((m) => `${m[1]}/${m[2]}`);
    assert.equal(examples.length, 6);
    assert.ok(examples.includes('quiz/one-right-answer'), examples.join());
    // the overview links the one-block pages (they work without JavaScript)
    assert.match(html, /<a href="\/_dev\/blocks\/quiz" data-overview-link="quiz">Quiz<\/a>/);
    // nothing of the site is loaded by the navigator: no loader, no block stylesheet, no example HTML, no frame yet
    assert.doesNotMatch(html, /scripts\/components\.js|data-component-css|data-component=|<iframe/);
    assert.match(html, /data-frame-base="\/_dev\/blocks\/"/);
    const client = /<script src="\/_dev\/reload\.js" data-generation="\d+" data-server="[\w-]+" defer>/;
    assert.match(html, client, 'reloads with --watch like pages');
  });

  test('/_dev/blocks/<name>: one block in the page shell with only its stylesheets and the loader, HTML and Markdown toggles; an unknown name is the 404 page', async () => {
    const { status, html } = await page(origin, '/_dev/blocks/quiz');
    assert.equal(status, 200);
    assert.match(html, /<html lang="en" data-env="local" data-html-contract="2">/);
    assert.match(html, /<link rel="stylesheet" href="\/components\/quiz\/quiz\.css" data-component-css="quiz">/);
    assert.doesNotMatch(html, /data-component-css="(note|steps)"/);
    assert.match(html, /<script type="module" src="\/scripts\/components\.js"><\/script>/);
    assert.match(html, /data-block="quiz"/);
    assert.doesNotMatch(html, /data-block="note"/);
    assert.match(html, /<div class="fw-catalog-render">\n<section data-section>\n<div data-component="quiz" class="quiz">/);
    assert.match(html, /<summary>HTML<\/summary><pre><code>&lt;section data-section&gt;/);
    assert.match(html, /<summary>Markdown<\/summary><pre><code>:::quiz/);
    assert.match(html, /id="quiz--one-right-answer"/, 'the example anchors stay');
    assert.match(html, /<a href="\/_dev\/blocks#block-quiz" target="_top">All blocks<\/a>/);
    assert.match(html, /prefers-color-scheme/, 'the colour-scheme script of the canvas');
    assert.equal((await page(origin, '/_dev/blocks/nope')).status, 404);
    assert.equal((await page(origin, '/_dev/blocks/quiz/more')).status, 404);
  });

  test('/_foliwake/blocks: the author navigator; /_foliwake/blocks/<name>: labels, Markdown to write, the look, no developer panels', async () => {
    const nav = await page(origin, '/_foliwake/blocks');
    assert.equal(nav.status, 200);
    assert.match(nav.html, /data-frame-base="\/_foliwake\/blocks\/"/);
    assert.match(nav.html, /<a href="#block-quiz" data-nav><span class="fwn-name">Quiz<\/span>/);
    assert.doesNotMatch(nav.html, /error\(s\)|_dev\/diagnostics|scripts\/components\.js/);
    const { status, html } = await page(origin, '/_foliwake/blocks/quiz');
    assert.equal(status, 200);
    assert.match(html, /<h2 class="fw-catalog-chrome">Quiz <code>:::quiz<\/code><\/h2>/);
    assert.match(html, /<p class="fw-catalog-caption">Write<\/p><pre><code>:::quiz\n\n### Which file/);
    assert.match(html, /<link rel="stylesheet" href="\/components\/quiz\/quiz\.css" data-component-css="quiz">/);
    assert.doesNotMatch(html, /fw-catalog-problems|<summary>HTML/);
    assert.equal((await page(origin, '/_foliwake/blocks/nope')).status, 404);
  });

  test('a block without examples says how to add one; an invalid example shows its problems; a change reloads', async () => {
    await site.write('components/steps/steps.example.md', '');
    await site.write('components/tip/tip.json', JSON.stringify({ label: { en: 'Tip' }, fields: [{ name: 'text', type: 'text' }] }));
    const generation = server.reload.generation();
    await site.write('components/note/note.example.md', BROKEN);
    const deadline = Date.now() + 10000;
    while (server.reload.generation() === generation && Date.now() < deadline) await sleep(50);
    assert.ok(server.reload.generation() > generation, 'the example change reloaded open pages');
    const nav = (await page(origin, '/_dev/blocks')).html;
    assert.match(nav, /<li data-block="tip"[^>]*>.*?<span class="fwn-badge">no example<\/span>/);
    assert.match(nav, /<a href="#block-note\/broken-one"><span class="fwn-name">Broken &lt;one&gt;<\/span><span class="fwn-badge error">1 error\(s\)<\/span>/, 'example badge, title escaped');
    assert.match(nav, /<a href="#block-note" data-nav><span class="fwn-name">Note<\/span><span class="fwn-badge">2<\/span><span class="fwn-badge error">1 error\(s\)<\/span>/);
    assert.match(nav, /<a href="#block-steps" data-nav>.*?<span class="fwn-badge error">1 error\(s\)<\/span>/, 'a file problem counts for its block');
    assert.match((await page(origin, '/_dev/blocks/tip')).html, /data-block="tip">[\s\S]*?No example yet\. Create <code>components\/tip\/tip\.example\.md<\/code>/);
    const note = (await page(origin, '/_dev/blocks/note')).html;
    assert.match(note, /<li class="error"><code>components\/note\/note\.example\.md:11:1<\/code> <strong>BLOCKS_CONTENT_UNEXPECTED<\/strong>/);
    assert.match(note, /Broken &lt;one&gt;/, 'titles are escaped');
    assert.match((await page(origin, '/_dev/blocks/steps')).html, /<strong>EXAMPLE_EMPTY<\/strong>/);
  });

  test('invalid block definitions: a 500 page naming the file', async () => {
    await site.write('components/tip/tip.json', '{"fields": [{"name": "text", "type": "nope"}]}');
    const { status, html } = await page(origin, '/_dev/blocks');
    assert.equal(status, 500);
    assert.match(html, /components\/tip\/tip\.json/);
    assert.ok(isCodeFile('components/note/note.example.md'));
    assert.ok(!isCodeFile('content/note.example.md'));
  });
});

describe('dev --remote', () => {
  let site;
  let server;
  let origin;
  const fetched = [];
  before(async () => {
    site = await starterSite();
    server = createRemoteDevServer({
      cwd: site.cwd,
      target: { channel: 'preview', origin: 'https://preview.example.org', auth: null, from: 'test' },
      authorization: null,
      log: () => {},
      fetch: async (url) => {
        fetched.push(String(url));
        return new Response('<html><body><main><p>remote</p></main></body></html>', { headers: { 'content-type': 'text/html' } });
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await site?.remove();
  });

  test('the catalog pages come from the local checkout, not from the remote site', async () => {
    const dev = await page(origin, '/_dev/blocks');
    assert.equal(dev.status, 200);
    assert.match(dev.html, /3 block\(s\), 6 example\(s\)/);
    const author = await page(origin, '/_foliwake/blocks');
    assert.equal(author.status, 200);
    assert.match(author.html, /data-catalog-nav/);
    const one = await page(origin, '/_foliwake/blocks/note');
    assert.equal(one.status, 200);
    assert.match(one.html, /data-foliwake-catalog/);
    assert.equal((await page(origin, '/_dev/blocks/quiz')).status, 200);
    assert.equal((await page(origin, '/_dev/blocks/nope')).status, 404);
    assert.deepEqual(fetched, []);
  });
});
