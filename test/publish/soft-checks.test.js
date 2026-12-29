// Soft checks: a block the code does not
// define is a warning in preview, shown as a problem box on that page only; publication and a
// release stay strict.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { readMigrationSiteBlocks } from '../../dist/operations/site-content.js';
import { LESSON, lessonPage, prepareCode, writeTemplate } from '../templates/helpers.js';
import { unreadBlockLines } from '../../dist/publish/unread-block-warnings.js';
import { cleanupAll, commitCode, editFile, live, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

const TIP = { label: { en: 'Tip' }, fields: [{ name: 'title', type: 'heading', level: 3 }, { name: 'body', type: 'text', max: null }] };
const page = (id, block) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\nauthoring: blocks-v2\n---\n# ${id}\n\n:::${block}\n\n### Look\n\nIn the mirrors.\n\n:::\n`;

async function defineTip(ws) {
  await mkdir(path.join(ws, 'components', 'tip'), { recursive: true });
  await writeFile(path.join(ws, 'components', 'tip', 'tip.json'), JSON.stringify(TIP, null, 2));
  await writeFile(path.join(ws, 'components', 'tip', 'tip.css'), '[data-component="tip"] { border: 1px solid; }\n');
  await editFile(ws, 'components/components.json', (text) => {
    const descriptor = JSON.parse(text);
    descriptor.components.tip = { css: true, js: false };
    return `${JSON.stringify(descriptor, null, 2)}\n`;
  });
  commitCode(ws, 'tip block');
}

/** A live site whose code defines `tip`, with page `good` live and page `odd` using a block it does not define. */
async function site() {
  const s = await setup();
  await defineTip(s.ws);
  const code = await s.publisher.prepareCode({ requestedBy: 'test' });
  assert.equal((await s.publisher.promoteCode({ codeRelease: code.codeRelease, requestedBy: 'test' })).state, 'committed');
  await writeContent(s.ws, 'good.md', page('good', 'tip'));
  assert.ok(['committed', 'done'].includes((await s.publisher.publish({ pages: ['good'], requestedBy: 'test' })).state));
  await writeContent(s.ws, 'odd.md', page('odd', 'dsl'));
  return { ...s, code: code.codeRelease };
}

const bodyOf = async (store, entry, prefix) => (await store.get(`${prefix}blobs/sha256/${entry.body.replace('sha256:', '')}`)).body.toString('utf8');

test('compile: soft mode warns and shows a problem box; strict mode is an error without a body', async () => {
  const s = await setup();
  await writeContent(s.ws, 'odd.md', page('odd', 'dsl'));
  const pack = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { tip: TIP } })).pack;
  const build = (soft) => buildSite({ cwd: s.ws, contentRoot: path.join(s.ws, 'content'), siteBlocks: { pack, soft } });
  const strict = (await build(false)).pages.find((p) => p.id === 'odd');
  assert.equal(strict.body, null);
  assert.equal(strict.diagnostics.find((d) => d.code === 'BLOCKS_UNKNOWN').severity, 'error');
  const soft = (await build(true)).pages.find((p) => p.id === 'odd');
  assert.equal(soft.diagnostics.find((d) => d.code === 'BLOCKS_UNKNOWN').severity, 'warning');
  assert.match(soft.body, /<aside data-foliwake-problem="BLOCKS_UNKNOWN"><p><strong>Block :::dsl cannot be shown with this code\.<\/strong><\/p><p>BLOCKS_UNKNOWN: /);
  // Markdown structure stays an error in soft mode too.
  await writeContent(s.ws, 'odd.md', page('odd', 'tip').replace(/:::\n$/, ''));
  assert.equal((await build(true)).pages.find((p) => p.id === 'odd').diagnostics.find((d) => d.code === 'MARKDOWN_BLOCK_UNCLOSED').severity, 'error');
});

test('a full preview keeps the page with a problem box and records it; the other pages are unaffected', async () => {
  const { store, publisher } = await site();
  const preview = await publisher.preview({ requestedBy: 'test' });
  assert.equal(preview.state, 'done', JSON.stringify(preview));
  const sr = await readJson(store, `preview/site-releases/${preview.siteRelease}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  assert.deepEqual(cr.entries['/odd'].metadata.problems, ['BLOCKS_UNKNOWN']);
  assert.equal(cr.entries['/good'].metadata.problems, undefined);
  assert.match(await bodyOf(store, cr.entries['/odd'], 'preview/'), /data-foliwake-problem/);
  // A selected preview of that page alone is not refused either.
  assert.equal((await publisher.preview({ pages: ['odd'], requestedBy: 'test' })).state, 'done');
});

test('publication stays strict: the page with the unknown block is refused, live unchanged', async () => {
  const { store, publisher } = await site();
  const before = (await live(store)).ref.site_release;
  const refused = await publisher.publish({ pages: ['odd'], requestedBy: 'test' });
  assert.equal(refused.code, 'PUBLISH_CONTENT_INVALID', JSON.stringify(refused));
  assert.equal((await live(store)).ref.site_release, before);
});

test('a release stays strict: the rebuild shows the problem, the commit refuses it and names the page', async () => {
  const { ws, store, publisher } = await site();
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* new design */\n`);
  commitCode(ws, 'new design');
  const code = (await publisher.prepareCode({ requestedBy: 'test' })).codeRelease;
  const prepared = await publisher.prepareMigration({ codeRelease: code, add: ['odd'], requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const before = (await live(store)).ref.site_release;
  const refused = await publisher.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' });
  assert.equal(refused.code, 'PUBLISH_CONTENT_INVALID', JSON.stringify(refused));
  assert.match(refused.message, /odd \(BLOCKS_UNKNOWN\)/);
  assert.equal((await live(store)).ref.site_release, before);

  const clean = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes((await publisher.commitMigration({ preview: clean.siteRelease, requestedBy: 'test' })).state));
});

test('compile: a blocks-v2 page without any block definitions is a warning with boxes in soft mode, an error strictly', async () => {
  const s = await setup();
  await writeContent(s.ws, 'odd.md', page('odd', 'tip'));
  const build = (soft) => buildSite({ cwd: s.ws, contentRoot: path.join(s.ws, 'content'), siteBlocks: { pack: null, problem: 'The live code defines no site blocks yet.', soft } });
  const strict = (await build(false)).pages.find((p) => p.id === 'odd');
  assert.equal(strict.body, null);
  assert.equal(strict.diagnostics.find((d) => d.code === 'BLOCKS_PACK_MISSING').severity, 'error');
  const soft = (await build(true)).pages.find((p) => p.id === 'odd');
  assert.ok(soft.body, 'rendered in soft mode');
  assert.ok(soft.diagnostics.every((d) => d.severity === 'warning'), JSON.stringify(soft.diagnostics));
  assert.match(soft.diagnostics.find((d) => d.code === 'BLOCKS_PACK_MISSING').message, /defines no site blocks yet/);
  assert.match(soft.body, /data-foliwake-problem/);
});

test('compile: block content the definition does not accept is a warning with a box in soft mode', async () => {
  const s = await setup();
  const odd = `---\nid: odd\npath: /odd\ntitle: odd\nauthoring: blocks-v2\n---\n# odd\n\n:::tip\n\n- a list the tip does not take\n\n:::\n`;
  await writeContent(s.ws, 'odd.md', odd);
  const pack = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { tip: TIP } })).pack;
  const build = (soft) => buildSite({ cwd: s.ws, contentRoot: path.join(s.ws, 'content'), siteBlocks: { pack, soft } });
  const strictCode = (await build(false)).pages.find((p) => p.id === 'odd').diagnostics.find((d) => d.code.startsWith('BLOCKS_'));
  assert.equal(strictCode.severity, 'error');
  const soft = (await build(true)).pages.find((p) => p.id === 'odd');
  assert.equal(soft.diagnostics.find((d) => d.code === strictCode.code).severity, 'warning');
  assert.match(soft.body, new RegExp(`data-foliwake-problem="${strictCode.code}"`));
});

test('a block the page\'s template does not allow: preview shows a box, the release refuses it naming the page, live unchanged', async () => {
  const { ws, store, publisher } = await site();
  await writeTemplate(ws, 'lesson', { ...LESSON, blocks: [] });
  const code = await prepareCode(publisher, ws);
  await writeContent(ws, 'lesson.md', lessonPage('authoring: blocks-v2\n', { body: '# One\n\n:::tip\n\n### Look\n\nIn the mirrors.\n\n:::\n' }));
  const prepared = await publisher.prepareMigration({ codeRelease: code, add: ['lesson-one'], requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  const sr = await readJson(store, `preview/site-releases/${prepared.siteRelease}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  assert.deepEqual(cr.entries['/lessons/one'].metadata.problems, ['TEMPLATE_BLOCK']);
  assert.match(await bodyOf(store, cr.entries['/lessons/one'], 'preview/'), /data-foliwake-problem="TEMPLATE_BLOCK"/);
  const before = (await live(store)).ref.site_release;
  const refused = await publisher.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' });
  assert.equal(refused.code, 'PUBLISH_CONTENT_INVALID', JSON.stringify(refused));
  assert.match(refused.message, /lesson-one \(TEMPLATE_BLOCK\)/);
  assert.equal((await live(store)).ref.site_release, before, 'live unchanged');
});

test('sync --code reads the target code strictly and checks the pages against it softly', async () => {
  const { store, code } = await site();
  const target = await readMigrationSiteBlocks(store, code, ['local-markdown']);
  assert.equal(target.soft, true);
  assert.ok(target.pack.blocks.has('tip'));
  await assert.rejects(readMigrationSiteBlocks(store, `cd_${'0'.repeat(64)}`, ['local-markdown']));
});

test('a block shown as text: the preview is made and its result names the line; publication is not refused', async () => {
  const { ws, publisher } = await site();
  await writeContent(ws, 'odd.md', page('odd', 'tip').replace(/authoring: .*\n/, ''));
  for (const pages of [undefined, ['odd']]) {
    const preview = await publisher.preview({ pages, requestedBy: 'test' });
    assert.equal(preview.state, 'done', JSON.stringify(preview));
    const [warning] = preview.warnings;
    assert.deepEqual([warning.code, warning.severity, warning.file], ['MARKDOWN_BLOCK_AS_TEXT', 'warning', 'odd.md']);
    const [line, ...more] = unreadBlockLines(preview);
    assert.match(line, /^odd\.md:8: `:::tip` is shown as text.*`authoring: blocks-v3`/);
    assert.deepEqual(more, []);
  }
  const published = await publisher.publish({ pages: ['odd'], requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  await writeContent(ws, 'odd.md', page('odd', 'tip'));
  assert.equal((await publisher.preview({ requestedBy: 'test' })).warnings, undefined);
});

test('many blocks shown as text: twenty lines, then how many more', () => {
  const one = { code: 'MARKDOWN_BLOCK_AS_TEXT', file: 'a.md', message: 'm', fix: 'f' };
  const warnings = Array.from({ length: 25 }, (_, line) => ({ ...one, line }));
  const lines = unreadBlockLines({ warnings });
  assert.equal(lines.length, 21);
  assert.match(lines.at(-1), /^5 more block\(s\)/);
});
