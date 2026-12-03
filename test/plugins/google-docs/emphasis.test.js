// Bold/italic serialization through the PRODUCTION renderer (review finding,
// 2026-10-22): a punctuation-only bold/italic run next to text, e.g. plain
// "Hello" + bold "!", was written as `Hello**\!**`, which CommonMark renders as
// the literal text "Hello**!**". Every case below goes Google document →
// readPage → the engine's buildSite. A case either renders exactly the intended
// <strong>/<em> HTML, or the page is refused with an explicit
// SOURCE_UNSUPPORTED error at the paragraph. A published body never contains a
// literal "*" that the author did not type.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { buildSite } from '../../../dist/content/index.js';
import { createPlugin } from './installed.js';
import { doc, DOC_MIME, FOLDER, listAll, makeOp, ok, openSession, para, run, validators as v } from './helpers.js';

const DOC = '1EmphDocEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE';
const title = para(['Case page\n'], 'TITLE');
const B = { bold: true };
const I = { italic: true };
const BI = { bold: true, italic: true };

async function readCase(t, elements) {
  const document = doc(DOC, 'Case', [title, para([...elements, run('\n')])]);
  const state = {
    files: { [FOLDER]: { name: 'F', mimeType: 'application/vnd.google-apps.folder', version: '1' }, [DOC]: { name: 'Case', mimeType: DOC_MIME, version: '9', parents: [FOLDER] } },
    docs: { [DOC]: document },
    images: {},
  };
  const settings = { auth: 'service-account', folderId: FOLDER, pages: [{ documentId: DOC, path: '/case' }] };
  const { session, google } = await openSession({ plugin: createPlugin(), state, settings });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch);
  const scan = await session.beginScan({ kind: 'all' }, op);
  const { items } = await listAll(session, scan.scanId, op);
  const item = items.find((i) => i.nativeId === DOC);
  const raw = await session.readPage({ scanId: scan.scanId, nativeId: DOC, pageId: 'case', expectedRevision: item.revision }, op);
  return ok(v.validatePageResult(raw, { nativeId: DOC, pageId: 'case' }), 'readPage');
}

// The production renderer: the engine's buildSite on the generated Markdown.
async function render(t, page) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-gdocs-emph-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'content'), { recursive: true });
  await writeFile(path.join(dir, 'content', 'case.md'), page.markdown);
  const site = await buildSite({ cwd: dir });
  const result = site.pages[0];
  assert.deepEqual(result.diagnostics.filter((d) => d.severity === 'error'), [], 'the engine accepts the page');
  // The paragraph after the <h1>.
  const match = /<\/h1>\s*<p>([\s\S]*?)<\/p>/.exec(result.body);
  assert.ok(match, result.body);
  return match[1];
}

/**
 * Each case: the runs of one paragraph, and either the exact rendered
 * paragraph HTML or 'error' (an explicit SOURCE_UNSUPPORTED refusal).
 */
const CASES = [
  // The reported case and punctuation at either edge.
  ['plain "Hello" + bold "!"', [run('Hello'), run('!', B)], 'error'],
  ['plain "Hello" + italic "!"', [run('Hello'), run('!', I)], 'error'],
  ['plain "Hello" + bold-italic "!"', [run('Hello'), run('!', BI)], 'error'],
  ['bold "(" + plain "note)"', [run('(', B), run('note)')], 'error'],
  ['plain "a" + bold "." + plain "b"', [run('a'), run('.', B), run('b')], 'error'],
  ['bold "!" + plain "Hello"', [run('!', B), run('Hello')], 'error'],
  // Punctuation formatting that Markdown CAN express: kept.
  ['plain "Hello " + bold "!"', [run('Hello '), run('!', B)], 'Hello <strong>!</strong>'],
  ['bold "!" alone', [run('!', B)], '<strong>!</strong>'],
  ['plain "Hello" + bold "!" + plain " there"', [run('Hello '), run('!', B), run(' there')], 'Hello <strong>!</strong> there'],
  ['bold "Hello!"', [run('Hello!', B)], '<strong>Hello!</strong>'],
  ['plain "(" + bold "note" + plain ")"', [run('('), run('note', B), run(')')], '(<strong>note</strong>)'],
  ['plain "say " + italic "\\"hi\\"" + plain "."', [run('say '), run('"hi"', I), run('.')], 'say <em>"hi"</em>.'],
  ['bold "Hello" + plain "!"', [run('Hello', B), run('!')], '<strong>Hello</strong>!'],
  // Mixed-style boundaries.
  ['bold "Hello" + plain " " + italic "world"', [run('Hello', B), run(' '), run('world', I)], '<strong>Hello</strong> <em>world</em>'],
  ['bold "Hello " + italic "world"', [run('Hello ', B), run('world', I)], '<strong>Hello</strong> <em>world</em>'],
  ['bold "Hel" + italic "lo"', [run('Hel', B), run('lo', I)], 'error'],
  ['italic "Hel" + bold "lo"', [run('Hel', I), run('lo', B)], 'error'],
  ['bold "a" + bold-italic "b"', [run('a', B), run('b', BI)], 'error'],
  ['bold "word" inside a word "un" + "word" + "ed"', [run('un'), run('word', B), run('ed')], 'un<strong>word</strong>ed'],
  ['italic inside a word', [run('un'), run('word', I), run('ed')], 'un<em>word</em>ed'],
  ['bold-italic "both"', [run('a '), run('both', BI), run(' b')], 'a <em><strong>both</strong></em> b'],
  ['literal asterisks are text', [run('2 * 3 = 6 and **not bold**')], '2 * 3 = 6 and **not bold**'],
];

for (const [name, runs, expected] of CASES) {
  test(`emphasis: ${name}`, async (t) => {
    const page = await readCase(t, runs);
    if (expected === 'error') {
      assert.equal(page.kind, 'error', `refused, not published: ${page.kind === 'ready' ? new TextDecoder().decode(page.markdown) : ''}`);
      assert.equal(page.diagnostic.code, 'SOURCE_UNSUPPORTED');
      assert.match(page.diagnostic.message, /cannot express this|cannot express this boundary/);
      assert.equal(page.diagnostic.origin?.kind === 'element' && page.diagnostic.origin.element, 'body.content[2] paragraph');
      return;
    }
    assert.equal(page.kind, 'ready', JSON.stringify(page.kind === 'error' ? page.diagnostic : null));
    const html = await render(t, page);
    assert.equal(html, expected);
  });
}

test('emphasis: a private-use marker character in the source is refused', async (t) => {
  const page = await readCase(t, [run('ab')]);
  assert.equal(page.kind, 'error');
  assert.equal(page.diagnostic.code, 'SOURCE_UNSUPPORTED');
  assert.match(page.diagnostic.message, /private-use character/);
});
