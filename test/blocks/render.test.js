// Examples through the page pipeline (src/blocks/render.ts): the HTML is what a
// page of the site gets for the same Markdown, diagnostics point at the example
// file's own lines, images are code files, and `page check` reports the examples.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { after, test } from 'node:test';

import { catalogOf, exampleDiagnostics, renderBlockExamples } from '../../dist/blocks/render.js';
import { buildSite } from '../../dist/content/index.js';
import { readSiteCode } from '../../dist/content/site-code.js';
import { FIGURE_DEFINITION, png, starterSite } from './helpers.js';

const CLI = path.resolve(import.meta.dirname, '../../src/cli/foliwake.js');
const cleanups = [];
after(() => Promise.all(cleanups.map((fn) => fn())));
async function site(options) {
  const s = await starterSite(options);
  cleanups.push(s.remove);
  return s;
}
const render = async (cwd) => renderBlockExamples({ codeRoot: cwd, siteCode: await readSiteCode(cwd) });

test('the starter examples render, every block of the site is listed, in name order', async () => {
  const s = await site();
  const blocks = await render(s.cwd);
  assert.deepEqual(blocks.map((b) => [b.name, b.file, b.examples.map((e) => e.id)]), [
    ['note', 'components/note/note.example.md', ['text-only', 'titled']],
    ['quiz', 'components/quiz/quiz.example.md', ['one-right-answer', 'explained']],
    ['steps', 'components/steps/steps.example.md', ['two-steps', 'titled']],
  ]);
  assert.deepEqual(exampleDiagnostics(blocks), []);
  const quiz = blocks[1].examples[1];
  assert.match(quiz.html, /<div data-component="quiz" class="quiz">/);
  assert.match(quiz.html, /data-correct="true"/);
  assert.doesNotMatch(quiz.html, /<h1/, 'the generated heading is removed');
  assert.deepEqual(quiz.components, ['quiz']);
  assert.match(blocks[0].introHtml, /A short remark next to the text/);
  assert.doesNotMatch(blocks[0].introHtml, /<h1/);
});

test('an example renders exactly as the same Markdown on a page (site default dialect blocks-v3)', async () => {
  const s = await site();
  const markdown = ':::steps\n\n### Publish\n\n- One **bold** step.\n- Two.\n\n:::\n\n---\n\nText after a section break.\n';
  await s.write('components/steps/steps.example.md', `<!-- example: Same {#same} -->\n\n${markdown}`);
  await s.write('content/same.md', `---\nid: same\npath: /same\ntitle: Same\n---\n# Example\n\n${markdown}`);
  const siteCode = await readSiteCode(s.cwd);
  const built = await buildSite({ cwd: s.cwd, contentRoot: path.join(s.cwd, 'content'), siteBlocks: { pack: siteCode.pack }, templates: siteCode.templates, authoringDefault: siteCode.authoringDefault });
  const page = built.pages.find((p) => p.id === 'same');
  assert.deepEqual(page.diagnostics, []);
  const example = (await render(s.cwd)).find((b) => b.name === 'steps').examples[0];
  assert.equal(example.html, page.body.replace(/<h1\b[^>]*>[\s\S]*?<\/h1>\n?/, ''));
  assert.match(example.html, /<section data-section>[\s\S]*<section data-section>/, 'sections of blocks-v3');
});

test('without a site default the examples use blocks-v2 (no sections)', async () => {
  const s = await site({ template: 'minimal' });
  await s.write('site.yaml', 'version: 1\n');
  const [note] = await render(s.cwd);
  assert.match(note.examples[0].html, /^<div data-component="note"/);
});

test('an invalid example: diagnostics at the lines of the example file, no HTML; other examples still render', async () => {
  const s = await site();
  await s.write('components/note/note.example.md', '# Note\n\n<!-- example: Good -->\n\n:::note\n\nFine.\n\n:::\n\n<!-- example: Broken -->\n\n:::note\n\n### Only a title\n\n:::\n\n<!-- example: Other block -->\n\n:::steps\n\n- a\n- b\n\n:::\n\n<!-- example: Unknown -->\n\n:::nope\n\nx\n\n:::\n');
  const [note] = await render(s.cwd);
  const [good, broken, other, unknown] = note.examples;
  assert.ok(good.html);
  assert.equal(broken.html, null);
  assert.deepEqual(broken.diagnostics.map((d) => [d.code, d.file, d.line]), [['BLOCKS_CONTENT_UNEXPECTED', 'components/note/note.example.md', 13]]);
  assert.equal(other.html, null);
  assert.deepEqual(other.diagnostics.map((d) => [d.code, d.line]), [['EXAMPLE_BLOCK_UNUSED', 19]]);
  assert.deepEqual(unknown.diagnostics.map((d) => [d.code, d.line]), [['BLOCKS_UNKNOWN', 30]]);
  assert.deepEqual(catalogOf([note]).blocks[0].examples.map((e) => e.id), ['good'], 'the catalog keeps only rendered examples');
});

test('a block without an example file is listed with file null; images are code files with their size', async () => {
  const s = await site({ template: 'minimal' });
  await s.write('components/figure/figure.json', FIGURE_DEFINITION);
  await s.write('components/figure/figure.css', '[data-component="figure"] { margin: 0; }\n');
  let blocks = await render(s.cwd);
  assert.deepEqual(blocks.map((b) => [b.name, b.file, b.examples.length]), [['figure', null, 0], ['note', 'components/note/note.example.md', 2]]);
  await s.write('components/figure/photo one.png', await png());
  await s.write('components/figure/figure.example.md', '<!-- example: Photo -->\n\n:::figure\n\n![A blue box](photo%20one.png)\n\nA caption.\n\n:::\n\n<!-- example: Missing image -->\n\n:::figure\n\n![Gone](gone.png)\n\n:::\n');
  blocks = await renderBlockExamples({ codeRoot: s.cwd, siteCode: await readSiteCode(s.cwd), urlOf: (p) => `/base/${p}` });
  const [photo, missing] = blocks[0].examples;
  assert.match(photo.html, /<img[^>]*src="\/base\/components\/figure\/photo one\.png"/);
  assert.match(photo.html, /width="40" height="20"/);
  assert.equal(missing.html, null);
  assert.deepEqual(missing.diagnostics.map((d) => [d.code, d.line]), [['CONTENT_IMAGE_NOT_FOUND', 15]]);
  const dev = await render(s.cwd);
  assert.match(dev[0].examples[0].html, /src="\/components\/figure\/photo%20one\.png"/, 'dev: the code file URL, encoded');
});

test('`page check` reports the problems of the examples with the pages', async () => {
  const s = await site();
  await s.write('components/note/note.example.md', '<!-- example: Broken -->\n\n:::note\n\n### Only a title\n\n:::\n');
  const run = spawnSync(process.execPath, [CLI, 'page', 'check', '--config', 'foliwake.config.json'], { cwd: s.cwd, encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /components\/note\/note\.example\.md:3:1 error BLOCKS_CONTENT_UNEXPECTED/);
});

test('a line that only looks like a marker is content and refused as raw HTML', async () => {
  const s = await site();
  await s.write('components/note/note.example.md', '<!-- example: A --> <!-- x -->\n\n:::note\n\nZ.\n\n:::\n');
  const [note] = await render(s.cwd);
  assert.equal(note.examples.length, 1);
  assert.equal(note.examples[0].html, null);
  assert.deepEqual(note.examples[0].diagnostics.map((d) => [d.code, d.line]), [['CONTENT_RAW_HTML', 1]]);
});
