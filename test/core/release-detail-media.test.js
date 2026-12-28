// `channels.changes` with `detail` over a real site: pages pushed, previewed and published through core, pictures of a
// real media catalog, and new code prepared from a commit (docs/contracts/release-diff.md).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { page } from '../catalog/asset-site.js';
import { commitCode } from '../publish/helpers.js';
import { grantOf, mediaSites, newRequest, png } from './media-site.js';
import { codesOf, pageIn } from './release-detail-site.js';

const T = { timeout: 180_000 };
const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};
const ARM = '![](asset:signs/arm)';

let t;
let core;
let arm;

const finished = async (operation) => {
  const done = await core.operations.wait({ site: 'a', id: operation.id, until: 'commit', timeoutMs: 60_000 });
  assert.equal(done.state, 'succeeded', JSON.stringify([done.error, done.result]));
  return done.result;
};
/** A migration answers its result at once. */
const committed = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

async function push(pages) {
  const files = Object.entries(pages).map(([id, body]) => ({
    path: `${id}.md`,
    data: Buffer.from(page(id, body)).toString('base64'),
  }));
  const selected = (await core.sources.list({ site: 'a' })).sources[0].selected?.snapshot ?? null;
  await finished(await core.sources.push({ site: 'a', source: 'content', files, expect: { selected } }));
}
const previewNow = async () => (await core.sites.status({ site: 'a' })).preview?.site_release ?? null;
const preview = async () =>
  finished(await core.channels.preview({ site: 'a', pages: null, expect: { preview: await previewNow() } }));
const publish = async (pages) =>
  finished(await core.channels.publish({ site: 'a', pages, expect: { preview: await previewNow() } }));
const changes = async (who = t.author) =>
  who.channels.changes({ site: 'a', preview: await previewNow(), detail: true });

before(async () => {
  t = await mediaSites({ ids: ['a'], sources: [SOURCE] });
  core = t.operator;
  const file = await t.upload('a', await png(60, 20, '#aa1111'));
  arm = (await core.media.create({ site: 'a', request: newRequest(), path: 'signs/arm', file, alt: 'An arm' })).item;
  await push({ home: 'Hello.', twice: `${ARM}\n\n${ARM}`, once: ARM });
  await preview();
  await publish(['home', 'twice', 'once']);
});
after(() => t?.close());

test('right after a publication of everything nothing differs', T, async () => {
  const { detail } = await changes();
  assert.deepEqual([detail.total, detail.warnings, detail.names, detail.sameCode], [0, [], null, true]);
  assert.deepEqual(detail.publication, { code: 'pages-only', newCode: null, onlyLive: 'stay', blocked: [] });
  const { preview: now, live } = detail.releases;
  assert.equal(now.sources[0].id, 'content');
  assert.equal(now.sources[0].snapshot, live.sources[0].snapshot);
  assert.match(live.codeRevisions[0], /^(git:)?[0-9a-f]{40}$/);
});

test('one of two uses lost, a picture replaced and renamed: told with its name of now', T, async () => {
  const file = await t.upload('a', await png(60, 24, '#aa1111'));
  const change = (item) => ({ site: 'a', request: newRequest(), item: `~${item.id}`, rev: item.rev });
  await push({ home: 'Hello.', twice: `${ARM}\n\nText.`, once: ARM });
  await preview();
  const lost = await changes();
  const [told] = pageIn(lost, 'twice').difference.items.changes;
  assert.deepEqual(
    [told.change, told.live, told.preview],
    ['fewer', [{ version: 1, places: 2 }], [{ version: 1, places: 1 }]],
  );
  assert.deepEqual(codesOf(lost), ['PAGE_LOST_PICTURES twice']);

  arm = (await core.media.addVersion({ ...change(arm), file })).item;
  arm = (await core.media.move({ ...change(arm), to: 'signs/left-arm' })).item;
  await preview();
  const answer = await changes();
  const [replaced] = pageIn(answer, 'once').difference.items.changes;
  assert.deepEqual(
    [replaced.change, replaced.replaced, replaced.live, replaced.preview],
    ['replaced', 1, [{ version: 1, places: 1 }], [{ version: 2, places: 1 }]],
  );
  assert.deepEqual(replaced.now, { title: arm.title, path: 'signs/left-arm', version: 2 });
  assert.equal(answer.detail.names, 'read');
});

test('who may not read Media is told how many of its items changed, and that the rest is withheld', T, async () => {
  const answer = await changes(t.as(grantOf('ci')));
  const { items } = pageIn(answer, 'once').difference;
  assert.deepEqual(items, { state: 'compared', details: 'withheld', count: 1, changes: [] });
  assert.equal(answer.detail.names, null);
  assert.ok(!JSON.stringify(answer).includes(arm.id));
});

test('a source synced after the preview is known to block a publication', T, async () => {
  await push({ home: 'Hello again.', twice: ARM, once: ARM });
  const { publication } = (await changes()).detail;
  assert.deepEqual(publication.blocked, [{ code: 'SNAPSHOT_CHANGED', source: 'content' }]);
  await preview();
});

test('new code waits: its pages are told apart from edits, and the release of the code is named', T, async () => {
  const { codeRoot } = await t.runtime.siteSettings('a');
  await appendFile(path.join(codeRoot, 'styles', 'styles.css'), '\n/* new code */\n');
  const commit = commitCode(codeRoot, 'new code');
  const { codeRelease } = await finished(await core.code.prepare({ site: 'a' }));
  committed(await core.migration.prepare({ site: 'a', code: codeRelease, remove: ['home'] }));
  const answer = await changes();
  const { publication, releases, sameCode } = answer.detail;
  assert.deepEqual(publication, {
    code: 'code-waits',
    newCode: codeRelease,
    onlyLive: 'removed-by-migration',
    blocked: [],
  });
  assert.deepEqual([sameCode, releases.preview.code], [false, codeRelease]);
  assert.ok(releases.preview.codeRevisions.some((revision) => revision.endsWith(commit)));
  assert.equal(pageIn(answer, 'home').change, 'live-only');
  assert.ok(codesOf(answer).includes('PAGES_ONLY_ON_LIVE'));
  committed(await core.migration.commit({ site: 'a', expect: { preview: releases.preview.id, code: codeRelease } }));
  const { detail } = await changes();
  assert.deepEqual([detail.total, detail.publication.code], [0, 'pages-only'], 'the page left live with the code');
});

test('a migration on the code live has: what it left out is told to go, and goes', T, async () => {
  const code = (await core.sites.status({ site: 'a' })).live.code_release;
  committed(await core.migration.prepare({ site: 'a', code, remove: ['once'] }));
  const answer = await changes();
  const { sameCode, publication } = answer.detail;
  assert.deepEqual([sameCode, publication.code, publication.onlyLive], [true, 'pages-only', 'removed-by-migration']);
  assert.deepEqual(codesOf(answer), ['PAGES_ONLY_ON_LIVE']);
  committed(await core.migration.commit({ site: 'a', expect: { preview: answer.preview, code } }));
  const live = (await core.pages.list({ site: 'a' })).pages.filter(({ livePath }) => livePath !== null);
  assert.deepEqual(
    live.map(({ id }) => id),
    ['twice'],
  );
});
