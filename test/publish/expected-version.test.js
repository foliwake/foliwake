// Publish with an expected version.
// Engine level (the publisher itself, memory store): a publication that names
// the reviewed preview is refused when the preview, a source snapshot it was
// built from, or a selected page changed; only the selected pages are
// published; refs/live.json never changes on a refusal.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { comparePrepared } from '../../dist/publish/expected-version.js';
import { cleanupAll, commitCode, dbIn, editFile, helpPage, live, open, questionsPage, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

const INPUT_A = { docs: { snapshot: 'ss_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sequence: 1, revision: 'r1', selected_at: '2026-10-20T10:00:00.000Z' } };
const INPUT_B = { docs: { snapshot: 'ss_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', sequence: 2, revision: 'r2', selected_at: '2026-10-20T11:00:00.000Z' } };

const liveBytes = async (store) => (await store.get('refs/live.json')).body;

function expectDifferentBuild(before, after) {
  const entry = {
    page_id: 'guide',
    body: `sha256:${'0'.repeat(64)}`,
    source_digest: `sha256:${'1'.repeat(64)}`,
    metadata: { title: 'Guide', description: null, components: [] },
    media: [],
  };
  const cr = { html_contract: 2, entries: { '/guide': { ...entry, ...before } } };
  const reviewed = { cr, pendingCode: null, preparedPages: ['guide'] };
  const prepared = [{ path: '/guide', entry: { ...entry, ...after }, htmlContract: 2 }];
  assert.throws(() => comparePrepared(prepared, reviewed, { preview: 'sr_1' }), {
    code: 'PUBLISH_PREVIEW_CHANGED',
    message: /Its source did not change.*built differently.*Review the preview again/,
  });
}

test('a picture loses a width since preview without a source edit', () => {
  const full = `media/${'a'.repeat(64)}.webp`;
  const small = `media/${'b'.repeat(64)}.webp`;
  expectDifferentBuild({ media: [small, full] }, { media: [full] });
});

test('a different language setting changes a page without pictures or a source edit', () => {
  const metadata = { title: 'Guide', description: null, components: [] };
  expectDifferentBuild({ metadata: { ...metadata, lang: 'en' } }, { metadata: { ...metadata, lang: 'fr' } });
});

test('expect: the reviewed preview publishes only the selected pages; previewVersion() reports the pinned snapshots', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions', 'help'] });
  const before = await live(store);
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  await writeContent(ws, 'help.md', helpPage('Reviewed help.'));
  const preview = await publisher.preview({ inputs: INPUT_A });
  assert.equal(preview.state, 'done');
  assert.deepEqual(preview.inputs, INPUT_A);
  const version = await publisher.previewVersion();
  assert.equal(version.site_release, preview.siteRelease);
  assert.deepEqual(version.inputs, INPUT_A);
  assert.deepEqual(version.pages.sort(), ['help', 'home', 'questions']);

  const result = await publisher.publish({ pages: ['questions'], expect: { preview: preview.siteRelease, sources: { docs: INPUT_A.docs.snapshot } }, inputs: INPUT_A });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  const after1 = await live(store);
  const entry = (state, id) => Object.entries(state.cr.entries).find(([, e]) => e.page_id === id);
  assert.notDeepEqual(entry(after1, 'questions'), entry(before, 'questions'), 'the selected page changed');
  assert.deepEqual(entry(after1, 'help'), entry(before, 'help'), 'an unselected previewed page stays as it was live');
  assert.deepEqual(entry(after1, 'home'), entry(before, 'home'));
  publisher.close();
});

test('expect: a newer preview, a changed page, an unpreviewed page or a moved snapshot is refused; live unchanged', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions'] });
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const reviewed = await publisher.preview({ pages: ['questions'], inputs: INPUT_A });
  assert.equal(reviewed.state, 'done');
  const liveBefore = await liveBytes(store);

  // 1. The page changed after the preview: never publish an unreviewed version.
  await writeContent(ws, 'questions.md', questionsPage('Edited after the review.'));
  let result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease }, inputs: INPUT_A });
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED');
  assert.match(result.message, /differs from the reviewed preview .*Review the preview again/);
  assert.deepEqual(await liveBytes(store), liveBefore);
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));

  // 2. The selected snapshot moved (a sync after the review): refused, never substituted.
  result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease }, inputs: INPUT_B });
  assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED');
  assert.match(result.message, /Source "docs" changed since the preview: .*ss_a+ .*ss_b+ /);
  // …and what the reviewer saw must be what the preview was built from.
  result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease, sources: { docs: INPUT_B.docs.snapshot } }, inputs: INPUT_A });
  assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED');
  assert.deepEqual(await liveBytes(store), liveBefore);

  // 3. A page that was not previewed (help is new: not live, not in the preview).
  await writeContent(ws, 'help.md', helpPage('Never previewed.'));
  result = await publisher.publish({ pages: ['help'], expect: { preview: reviewed.siteRelease }, inputs: INPUT_A });
  assert.equal(result.code, 'PUBLISH_NOT_PREVIEWED');
  assert.deepEqual(await liveBytes(store), liveBefore);

  // 4. Another preview replaced the reviewed one.
  const newer = await publisher.preview({ pages: ['questions'], inputs: INPUT_A });
  result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease }, inputs: INPUT_A });
  assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED');
  assert.match(result.message, new RegExp(`you reviewed ${reviewed.siteRelease}, the current preview is ${newer.siteRelease}`));
  assert.deepEqual(await liveBytes(store), liveBefore, 'refs/live.json never changed on a refusal');

  // The current preview publishes.
  result = await publisher.publish({ pages: ['questions'], expect: { preview: newer.siteRelease }, inputs: INPUT_A });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  publisher.close();
});

test('expect: snapshots not recorded for the preview → PUBLISH_PREVIEW_UNVERIFIED; malformed expect → PUBLISH_BAD_REQUEST', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions'] });
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const legacy = await publisher.preview({ pages: ['questions'] }); // a preview made without recorded inputs
  const liveBefore = await liveBytes(store);
  let result = await publisher.publish({ pages: ['questions'], expect: { preview: legacy.siteRelease }, inputs: INPUT_A });
  assert.equal(result.code, 'PUBLISH_PREVIEW_UNVERIFIED');
  result = await publisher.publish({ pages: ['questions'], expect: { preview: 'latest' } });
  assert.equal(result.code, 'PUBLISH_BAD_REQUEST');
  result = await publisher.publish({ pages: ['questions'], expect: { preview: legacy.siteRelease }, inputs: { docs: { snapshot: 1 } } });
  assert.equal(result.code, 'PUBLISH_BAD_REQUEST');
  assert.deepEqual(await liveBytes(store), liveBefore);
  // A site without snapshot sources (no inputs): the content comparison alone applies.
  result = await publisher.publish({ pages: ['questions'], expect: { preview: legacy.siteRelease } });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.equal((await readJson(store, 'refs/live.json')).generation, 3);
  publisher.close();
});

test('without expect the publisher behaves as before (backward compatible)', async () => {
  const { ws, publisher } = await setup();
  await writeContent(ws, 'help.md', helpPage('No preview at all.'));
  const result = await publisher.publish({ pages: ['help'] });
  assert.equal(result.state, 'committed');
  assert.equal(result.inputs, undefined);
  publisher.close();
});

// The content + code pair: a page is its content rendered with a code
// release; the reviewed preview goes live only with the code it was rendered with.
async function newCode(ws, publisher, label) {
  await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* ${label} */\n`);
  const sha = commitCode(ws, label);
  const prepared = await publisher.prepareCode({});
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  return { codeRelease: prepared.codeRelease, sha };
}

test('code promoted between preview and publish → PUBLISH_CODE_CHANGED, live unchanged; preview again → accepted', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions'] });
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const reviewed = await publisher.preview({ pages: ['questions'], inputs: INPUT_A });
  const previewCode = (await readJson(store, `preview/site-releases/${reviewed.siteRelease}.json`)).code_release;
  let version = await publisher.previewVersion();
  assert.equal(version.code_release, previewCode);
  assert.equal(version.live_code_release, previewCode);

  const code = await newCode(ws, publisher, 'new layout');
  assert.ok(['done', 'committed'].includes((await publisher.promoteCode({ codeRelease: code.codeRelease, sourceRevision: code.sha })).state));
  version = await publisher.previewVersion();
  assert.equal(version.code_release, previewCode, 'the preview keeps the code it was rendered with');
  assert.equal(version.live_code_release, code.codeRelease);
  const liveBefore = await liveBytes(store);
  const refused = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease }, inputs: INPUT_A });
  assert.equal(refused.state, 'failed');
  assert.equal(refused.code, 'PUBLISH_CODE_CHANGED');
  assert.match(refused.message, new RegExp(`rendered with code ${previewCode}, live now runs code ${code.codeRelease}.*Review the preview again`));
  assert.deepEqual(await liveBytes(store), liveBefore, 'refs/live.json unchanged');

  // A new preview renders with the live code: that version publishes.
  const again = await publisher.preview({ pages: ['questions'], inputs: INPUT_A });
  assert.equal((await readJson(store, `preview/site-releases/${again.siteRelease}.json`)).code_release, code.codeRelease);
  const ok = await publisher.publish({ pages: ['questions'], expect: { preview: again.siteRelease }, inputs: INPUT_A });
  assert.equal(ok.state, 'committed', JSON.stringify(ok));
  assert.equal((await live(store)).sr.code_release, code.codeRelease);
  publisher.close();
});

test('code rolled back between preview and publish → PUBLISH_CODE_CHANGED, live unchanged', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions'] });
  const original = (await live(store)).sr.code_release;
  const code = await newCode(ws, publisher, 'second');
  assert.ok(['done', 'committed'].includes((await publisher.promoteCode({ codeRelease: code.codeRelease, sourceRevision: code.sha })).state));
  await writeContent(ws, 'questions.md', questionsPage('Reviewed with the second code.'));
  const reviewed = await publisher.preview({ pages: ['questions'], inputs: INPUT_A });
  const rolled = await publisher.rollbackCode({ to: original });
  assert.ok(['done', 'committed'].includes(rolled.state), JSON.stringify(rolled));
  const liveBefore = await liveBytes(store);
  const refused = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease }, inputs: INPUT_A });
  assert.equal(refused.code, 'PUBLISH_CODE_CHANGED');
  assert.deepEqual(await liveBytes(store), liveBefore);
  publisher.close();
});

test('live code changed by another state database while the publication commits → refused on rebase, never rebased onto the new code', async () => {
  let racer = null;
  const hooks = { afterPrepared: async () => { if (racer) { const run = racer; racer = null; await run(); } } };
  const { ws, store, publisher } = await setup({ hooks });
  await publisher.publish({ pages: ['home', 'questions'] });
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const reviewed = await publisher.preview({ pages: ['questions'], inputs: INPUT_A });
  const other = await open(ws, store, { dbPath: dbIn(ws, 'other.sqlite') });
  racer = async () => {
    const code = await newCode(ws, other, 'racing code');
    assert.ok(['done', 'committed'].includes((await other.promoteCode({ codeRelease: code.codeRelease, sourceRevision: code.sha })).state));
  };
  const result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease }, inputs: INPUT_A });
  assert.equal(result.code, 'PUBLISH_CODE_CHANGED', JSON.stringify(result));
  assert.match(result.message, /Live code changed while this publication was prepared/);
  const now = await live(store);
  assert.equal(now.sr.operation.kind, 'code_release', 'live is the racing promotion, not a rebased publication');
  other.close();
  publisher.close();
});

test('another state database previews between the pin and the live CAS → the publication is refused before its CAS', async () => {
  let racer = null;
  const hooks = { afterPrepared: async () => { if (racer) { const run = racer; racer = null; await run(); } } };
  const { ws, store, publisher } = await setup({ hooks });
  await publisher.publish({ pages: ['home', 'questions'] });
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const reviewed = await publisher.preview({ pages: ['questions'], inputs: INPUT_A });
  const other = await open(ws, store, { dbPath: dbIn(ws, 'other.sqlite') });
  let racing = null;
  racer = async () => {
    racing = await other.preview({ pages: ['questions'], inputs: INPUT_A });
  };
  const liveBefore = await liveBytes(store);
  const result = await publisher.publish({ pages: ['questions'], expect: { preview: reviewed.siteRelease }, inputs: INPUT_A });
  assert.equal(racing.state, 'done');
  assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(result));
  assert.match(result.message, new RegExp(`while this publication was prepared: you reviewed ${reviewed.siteRelease}, the current preview is ${racing.siteRelease}`));
  assert.deepEqual(await liveBytes(store), liveBefore);
  other.close();
  publisher.close();
});

test('a page the preview only copied from live, changed since → PUBLISH_NOT_PREVIEWED', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions', 'help'] });
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const reviewed = await publisher.preview({ pages: ['questions'], inputs: INPUT_A }); // help is copied from live
  await writeContent(ws, 'help.md', helpPage('Changed after the preview, never previewed.'));
  const liveBefore = await liveBytes(store);
  const result = await publisher.publish({ pages: ['help'], expect: { preview: reviewed.siteRelease }, inputs: INPUT_A });
  assert.equal(result.code, 'PUBLISH_NOT_PREVIEWED', JSON.stringify(result));
  assert.match(result.message, /did not prepare it/);
  assert.deepEqual(await liveBytes(store), liveBefore);
  publisher.close();
});
