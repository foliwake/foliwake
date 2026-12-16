// Conversion cases through readPage: the component-table convention, unsupported
// structures with element-level origins, warnings, headings, tabs, escaping and images.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPlugin } from './installed.js';
import { cell, doc, DOC_MIME, engineValidate, FOLDER, image, imageObject, listAll, makeOp, ok, openSession, para, PNG, run, table, validators as v } from './helpers.js';

const DOC = '1CaseDocEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE';
const IMG = 'https://lh3.googleusercontent.com/docsz/case-image-PRIVATE';
const title = para(['Case page\n'], 'TITLE');

/** Reads one document built for the case; returns the validated page result. */
async function readCase(t, document, { mapping = {}, images = {}, nativeId = DOC, limits } = {}) {
  const state = {
    files: { [FOLDER]: { name: 'F', mimeType: 'application/vnd.google-apps.folder', version: '1' }, [DOC]: { name: 'Case', mimeType: DOC_MIME, version: '9', parents: [FOLDER] } },
    docs: { [DOC]: document },
    images,
  };
  const settings = { auth: 'service-account', folderId: FOLDER, pages: [{ documentId: DOC, path: '/case', ...mapping }] };
  const { session, google } = await openSession({ plugin: createPlugin(), state, settings });
  t.after(() => session.close());
  const { op } = makeOp(google.fetch, limits ? { limits } : {});
  const scan = await session.beginScan({ kind: 'all' }, op);
  const { items } = await listAll(session, scan.scanId, op);
  const item = items.find((i) => i.nativeId === nativeId);
  assert.ok(item, `listed ${nativeId}`);
  const raw = await session.readPage({ scanId: scan.scanId, nativeId, pageId: 'case', expectedRevision: item.revision }, op);
  const page = ok(v.validatePageResult(raw, { nativeId, pageId: 'case' }), 'readPage');
  // Every ready page also goes through the engine's real page validator.
  const engine = page.kind === 'ready' ? await engineValidate(session, scan.scanId, nativeId, page) : null;
  return { page, engine, session, scan, op, items };
}

const text = (page) => (page.kind === 'ready' ? new TextDecoder().decode(page.markdown) : assert.fail(`ready expected, got ${JSON.stringify(page)}`));
/** The origin the engine would give a diagnostic on the first line matching `pattern`. */
function originOfLine(page, pattern) {
  const lines = text(page).split('\n');
  const line = lines.findIndex((l) => pattern.test(l)) + 1;
  assert.ok(line > 0, `a line matches ${pattern}`);
  assert.equal(page.locations.kind, 'ranges');
  return page.locations.ranges.find((r) => r.fromLine <= line && line <= r.toLine)?.origin;
}
const heroTable = (...rows) => table([[cell('component'), cell('hero')], ...rows.map(([f, val]) => [cell(f), cell(val)])]);

test('component table: fields are mapped by name; YAML lines point at their rows', async (t) => {
  const { page, engine } = await readCase(t, doc(DOC, 'Case', [title, heroTable(['title', 'Hello'], ['description', 'World'])]));
  assert.deepEqual(engine, [], 'the engine accepts the page');
  assert.match(text(page), /```component\nname: hero\ntitle: "Hello"\ndescription: "World"\n```\n/);
  assert.deepEqual(originOfLine(page, /^description:/), { kind: 'element', document: DOC, tab: 't.0', element: 'body.content[2] table row 3', field: 'description' });
  assert.equal(originOfLine(page, /^name: hero/)?.field, 'component');
});

test('component table: an inserted row never shifts the mapping; reordered rows keep their values', async (t) => {
  const { page, engine } = await readCase(t, doc(DOC, 'Case', [title, heroTable(['title', 'Hello'], ['subtitle', 'Inserted'], ['description', 'World'])]));
  // The engine's real validator refuses the unknown field, and its diagnostic maps to the inserted row.
  const unknown = engine?.filter((d) => d.severity === 'error') ?? [];
  assert.equal(unknown.length, 1, JSON.stringify(engine));
  assert.equal(unknown[0]?.code, 'COMPONENT_FIELD_UNKNOWN');
  assert.deepEqual(unknown[0]?.origin, { kind: 'element', document: DOC, tab: 't.0', element: 'body.content[2] table row 3', field: 'subtitle' });
  const out = text(page);
  assert.match(out, /^title: "Hello"$/m);
  assert.match(out, /^description: "World"$/m);
  assert.match(out, /^subtitle: "Inserted"$/m);
  // The engine reports `subtitle` as an unknown hero field; that diagnostic lands on the inserted row.
  assert.deepEqual(originOfLine(page, /^subtitle:/), { kind: 'element', document: DOC, tab: 't.0', element: 'body.content[2] table row 3', field: 'subtitle' });
  const { page: reordered } = await readCase(t, doc(DOC, 'Case', [title, heroTable(['description', 'World'], ['title', 'Hello'])]));
  assert.match(text(reordered), /^title: "Hello"$/m);
  assert.match(text(reordered), /^description: "World"$/m);
});

test('component table: a missing field is left out (the engine reports it at the component row), never filled by position', async (t) => {
  const { page, engine } = await readCase(t, doc(DOC, 'Case', [title, heroTable(['description', 'Only a description'])]));
  // The engine reports the missing required field; it maps to the component table, never to another row's value.
  const missing = engine?.filter((d) => d.severity === 'error') ?? [];
  assert.equal(missing.length, 1, JSON.stringify(engine));
  assert.match(missing[0]?.message ?? '', /title/);
  assert.equal(missing[0]?.code, 'COMPONENT_FIELD_MISSING');
  assert.deepEqual(missing[0]?.origin, { kind: 'element', document: DOC, tab: 't.0', element: 'body.content[2] table row 1', field: 'component' });
  const fence = text(page).split('```component\n')[1] ?? '';
  assert.equal(fence, 'name: hero\ndescription: "Only a description"\n```\n');
  assert.equal(originOfLine(page, /^```component/)?.element, 'body.content[2] table row 1');
});

test('component table: lists by position number, image cell with alt text, explicit alt override', async (t) => {
  const document = doc(DOC, 'Case', [
    title,
    table([[cell('component'), cell('accordion')], [cell('items.2.title'), cell('Second')], [cell('items.1.title'), cell('First')], [cell('items.1.answer'), cell('A1')], [cell('items.2.answer'), cell('A2')], [cell(''), cell('')]]),
    table([[cell('component'), cell('hero')], [cell('title'), cell('T')], [cell('image'), cell([image('kix.i'), run('\n')])], [cell('image.alt'), cell('Explicit alt')]]),
  ], { inlineObjects: { 'kix.i': imageObject(IMG, '', 'Title alt') } });
  const { page, engine } = await readCase(t, document, { images: { [IMG]: { bytes: PNG } } });
  assert.deepEqual(engine, [], 'the engine accepts lists and the decoded image');
  const out = text(page);
  assert.match(out, /items:\n {2}- title: "First"\n {4}answer: "A1"\n {2}- title: "Second"\n {4}answer: "A2"\n/);
  assert.match(out, /image:\n {2}src: "\.\/[A-Za-z0-9_-]+-media\/[0-9a-f]{20}\.png"\n {2}alt: "Explicit alt"\n/);
  assert.equal(originOfLine(page, /^ {2}alt: "Explicit alt"/)?.field, 'image.alt');
});

const errorOf = (page) => (page.kind === 'error' ? page.diagnostic : assert.fail(`error expected, got ${page.kind}`));

test('component table: duplicate fields, gaps, merged cells, three columns and nameless rows are errors with row origins', async (t) => {
  const cases = [
    [heroTable(['title', 'a'], ['title', 'b']), /given twice/, 'body.content[2] table row 3'],
    [table([[cell('component'), cell('accordion')], [cell('items.1.title'), cell('x')], [cell('items.3.title'), cell('y')]]), /no position 2/, 'body.content[2] table row 2'],
    [table([[cell('component'), cell('hero')], [cell('title'), { ...cell('x'), tableCellStyle: { rowSpan: 1, columnSpan: 2 } }]]), /two unmerged cells/, 'body.content[2] table row 2'],
    [table([[cell('component'), cell('hero')], [cell('title'), cell('x'), cell('y')]]), /two unmerged cells/, 'body.content[2] table row 2'],
    [heroTable(['', 'value without a name']), /no field name/, 'body.content[2] table row 2'],
    [heroTable(['ti tle', 'x']), /not a field name/, 'body.content[2] table row 2'],
    [heroTable(['name', 'x']), /reserved/, 'body.content[2] table row 2'],
    [table([[cell('component'), cell('Not A Name!')]]), /name the component/, 'body.content[2] table row 1'],
  ];
  for (const [tbl, message, element] of cases) {
    const { page } = await readCase(t, doc(DOC, 'Case', [title, tbl]));
    const d = errorOf(page);
    assert.equal(d.code, 'SOURCE_UNSUPPORTED');
    assert.match(d.message, message);
    assert.equal(d.origin?.kind === 'element' && d.origin.element, element);
    assert.equal(d.origin?.kind === 'element' && d.origin.document, DOC);
    assert.equal(page.kind === 'error' && page.retryable, false);
  }
});

test('ordinary data tables are unsupported (error at the table element)', async (t) => {
  const { page } = await readCase(t, doc(DOC, 'Case', [title, table([[cell('Name'), cell('Age')], [cell('Ann'), cell('3')]])]));
  const d = errorOf(page);
  assert.match(d.message, /component tables/);
  assert.deepEqual(d.origin, { kind: 'element', document: DOC, tab: 't.0', element: 'body.content[2] table', field: null });
});

test('unsupported elements are errors with element origins and a count of further problems', async (t) => {
  const document = doc(DOC, 'Case', [
    title,
    para(['E = ', { equation: {} }, '\n']),
    para(['See note', { footnoteReference: { footnoteId: 'kix.fn1' } }, '\n']),
    para([{ person: { personProperties: { email: 'someone@example.org', name: 'Someone' } } }, '\n']),
    para([{ richLink: { richLinkProperties: { uri: 'https://docs.google.com/x', title: 'X' } } }, '\n']),
    para([image('kix.draw'), '\n']),
    para(['floating\n'], 'NORMAL_TEXT', { positionedObjectIds: ['kix.pos1'] }),
  ], { inlineObjects: { 'kix.draw': { inlineObjectProperties: { embeddedObject: { embeddedDrawingProperties: {} } } } }, footnotes: { 'kix.fn1': { content: [] } } });
  const { page } = await readCase(t, document);
  const d = errorOf(page);
  assert.equal(d.code, 'SOURCE_UNSUPPORTED');
  assert.match(d.message, /equation/);
  assert.match(d.message, /and 5 more problem/);
  assert.deepEqual(d.origin, { kind: 'element', document: DOC, tab: 't.0', element: 'body.content[2] paragraph', field: null });
  assert.ok(!JSON.stringify(page).includes('someone@example.org'), 'chip data is not echoed');
});

test('layout-only structures are dropped with warnings; unsafe and internal links become text', async (t) => {
  const document = doc(DOC, 'Case', [
    { tableOfContents: { content: [] } },
    title,
    para(['A subtitle\n'], 'SUBTITLE'),
    para(['before', { pageBreak: {} }, 'after\n']),
    para([run('struck', { strikethrough: true }), run(' and '), run('evil', { link: { url: 'javascript:alert(1)' } }), run(' and '), run('inside', { link: { headingId: 'h.x' } }), '\n']),
  ], { headers: { 'kix.h1': { content: [] } } });
  const { page, engine } = await readCase(t, document);
  assert.deepEqual(engine?.filter((d) => d.severity === 'error'), []);
  const out = text(page);
  assert.match(out, /^struck and evil and inside$/m);
  assert.ok(!out.includes('javascript'));
  const messages = page.kind === 'ready' ? page.diagnostics.map((d) => d.message).join('\n') : '';
  for (const expected of [/table of contents/, /Subtitle/, /Page and column breaks/, /Strikethrough/, /unsupported scheme/, /headings, bookmarks or tabs/, /headers are not part/]) assert.match(messages, expected);
  assert.ok(page.kind === 'ready' && page.diagnostics.every((d) => d.severity === 'warning' && d.origin?.kind === 'element' && d.nativeId === DOC));
});

test('a page needs exactly one Title / Heading 1', async (t) => {
  const none = await readCase(t, doc(DOC, 'Case', [para(['Only text\n'])]));
  assert.match(errorOf(none.page).message, /no paragraph in the Title or Heading 1 style/);
  const two = await readCase(t, doc(DOC, 'Case', [title, para(['Again\n'], 'HEADING_1')]));
  const d = errorOf(two.page);
  assert.match(d.message, /2 paragraphs/);
  assert.equal(d.origin?.kind === 'element' && d.origin.element, 'body.content[2] heading 1');
});

test('author text cannot inject fences, HTML, front matter or list syntax', async (t) => {
  const { page, engine } = await readCase(t, doc(DOC, 'Case', [title, para(['```component\u000bname: hero\u000b---\u000b<script>x</script>\n']), para(['- not a list\n']), para(['    four spaces\n'])]));
  const out = text(page);
  assert.ok(!/^```component/m.test(out.split('\n').slice(7).join('\n')), 'no fence from author text');
  assert.ok(!out.includes('<script>'));
  assert.match(out, /^\\`\\`\\`component\\$/m);
  assert.match(out, /^\\- not a list$/m);
  assert.match(out, /^four spaces$/m);
  assert.deepEqual(engine, [], 'the engine sees plain text: no raw HTML, no fence');
});

test('tabs: explicit selection, nested child tabs, one page per tab, unknown tab is missing', async (t) => {
  const tabsDoc = {
    documentId: DOC,
    title: 'Tabbed',
    tabs: [
      { tabProperties: { tabId: 't.0', title: 'Intro', index: 0 }, documentTab: { body: { content: [para(['Intro\n'], 'TITLE')] } },
        childTabs: [{ tabProperties: { tabId: 't.child', title: 'Details', index: 0, parentTabId: 't.0', nestingLevel: 1 }, documentTab: { body: { content: [para(['Details\n'], 'HEADING_1'), para(['Child text\n'])] } } }] },
    ],
  };
  const unselected = await readCase(t, tabsDoc);
  const d = errorOf(unselected.page);
  assert.match(d.message, /has 2 tabs \(t\.0 "Intro", t\.child "Details"\)/);
  assert.match(String(d.fix), /tabId/);
  const child = await readCase(t, tabsDoc, { mapping: { tabId: 't.child' }, nativeId: `${DOC}#t.child` });
  assert.match(text(child.page), /^# Details\n\nChild text\n$/m);
  assert.deepEqual(child.engine, []);
  assert.match(child.page.kind === 'ready' ? child.page.document : '', new RegExp(`^${DOC}--t[0-9a-f]{10}\\.md$`));
  assert.equal(originOfLine(child.page, /^# Details/)?.tab, 't.child');
  const gone = await readCase(t, tabsDoc, { mapping: { tabId: 't.nope' }, nativeId: `${DOC}#t.nope` });
  assert.equal(gone.page.kind, 'missing');
});

test('images: alt from title, GIF accepted, unknown bytes, missing image, oversized, foreign host, no contentUri', async (t) => {
  const withImage = (uri, alt = { description: '', title: 'Fallback title' }) =>
    doc(DOC, 'Case', [title, para([image('kix.a'), '\n'])], { inlineObjects: { 'kix.a': imageObject(uri, alt.description, alt.title) } });
  const gif = Uint8Array.from([...Buffer.from('GIF89a'), 1, 0, 1, 0, 0, 0, 0]);
  const good = await readCase(t, withImage(IMG), { images: { [IMG]: { bytes: gif, headers: { 'content-type': 'application/octet-stream' } } } });
  assert.match(text(good.page), /^!\[Fallback title\]\(\.\/[A-Za-z0-9_-]+-media\/[0-9a-f]{20}\.gif\)$/m);
  const svg = await readCase(t, withImage(IMG), { images: { [IMG]: { bytes: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), headers: { 'content-type': 'image/png' } } } });
  assert.equal(errorOf(svg.page).code, 'CONTENT_IMAGE_TYPE');
  assert.equal(errorOf(svg.page).origin?.kind === 'element' && errorOf(svg.page).origin?.element, 'inline object kix.a');
  const missing = await readCase(t, withImage(IMG), { images: {} });
  assert.equal(errorOf(missing.page).code, 'SOURCE_UNAVAILABLE');
  assert.equal(missing.page.kind === 'error' && missing.page.retryable, true);
  assert.ok(!JSON.stringify(missing.page).includes('googleusercontent'), 'the image URL is not in the diagnostic');
  const big = await readCase(t, withImage(IMG), { images: { [IMG]: { bytes: PNG } }, limits: { maxItems: 100, maxPageBytes: 1 << 20, maxMediaBytes: 16, maxRequests: 100 } });
  assert.equal(errorOf(big.page).code, 'SOURCE_LIMIT_EXCEEDED');
  const declared = await readCase(t, withImage(IMG), { images: { [IMG]: { bytes: PNG, headers: { 'content-length': String(50 << 20) } } } });
  assert.equal(errorOf(declared.page).code, 'SOURCE_LIMIT_EXCEEDED');
  const foreign = await readCase(t, withImage('https://evil.example.org/x.png'));
  assert.equal(errorOf(foreign.page).code, 'SOURCE_UNSUPPORTED');
  assert.match(errorOf(foreign.page).message, /unexpected location \(it is on host evil\.example\.org\)/);
  assert.ok(!errorOf(foreign.page).message.includes('x.png'), 'the refused file name is not in the diagnostic');
  const folder = await readCase(t, withImage('https://evil.example.org/docs-images-rt/x.png?key=k'));
  assert.match(errorOf(folder.page).message, /\(it is on host evil\.example\.org, path \/docs-images-rt\/\)/);
  assert.ok(!/x\.png|key=/.test(errorOf(folder.page).message), 'only the first folder of the path is shown');
  const plainHttp = await readCase(t, withImage('http://lh3.googleusercontent.com/x'));
  assert.equal(errorOf(plainHttp.page).code, 'SOURCE_UNSUPPORTED');
  const noUri = await readCase(t, doc(DOC, 'Case', [title, para([image('kix.a'), '\n'])], { inlineObjects: { 'kix.a': { inlineObjectProperties: { embeddedObject: { imageProperties: {} } } } } }));
  assert.match(errorOf(noUri.page).message, /does not offer for download/);
});

test('the converted page respects maxPageBytes', async (t) => {
  const long = para([`${'word '.repeat(400)}\n`]);
  const { page } = await readCase(t, doc(DOC, 'Case', [title, long]), { limits: { maxItems: 100, maxPageBytes: 500, maxMediaBytes: 1 << 20, maxRequests: 100 } });
  assert.equal(errorOf(page).code, 'SOURCE_LIMIT_EXCEEDED');
});

test('a picture without a description: reported in the text, decorative in a component table', async (t) => {
  const objects = { inlineObjects: { 'kix.i': imageObject(IMG) } };
  const images = { [IMG]: { bytes: PNG, type: 'image/png' } };
  const hero = table([
    [cell('component'), cell('hero')],
    [cell('title'), cell('T')],
    [cell('image'), cell([image('kix.i'), run('\n')])],
  ]);
  const inTable = await readCase(t, doc(DOC, 'Case', [title, hero], objects), { images });
  assert.match(text(inTable.page), /alt: ""/);
  assert.deepEqual(inTable.engine, [], 'the engine reads it as a choice (limitations)');
  const inText = await readCase(t, doc(DOC, 'Case', [title, para([image('kix.i'), '\n'])], objects), { images });
  assert.deepEqual(
    inText.engine.map((diagnostic) => diagnostic.code),
    ['CONTENT_IMAGE_ALT_MISSING'],
  );
});
