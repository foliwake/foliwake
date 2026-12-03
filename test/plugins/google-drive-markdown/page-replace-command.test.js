// `foliwake page replace` (core sources.replacePage, src/core/sources/replace-page.ts): the operator
// names a published page by its path and the Drive file that should feed it. Here the author deleted
// the lesson and uploaded it into another folder (another `[key]`, so another path): the sync binds
// it as a new, unpublished page and replaces nothing on its own. The command shows the plan, then
// applies it on confirmation: the page keeps its ID, address and live version; the next sync reads
// the new file as that page. A local folder store, so core reads the published pages itself.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';

import { buildSite } from '../../../dist/content/index.js';
import { replacePage } from '../../../dist/core/sources/replace-page.js';
import { createPublisher } from '../../../dist/publish/index.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../../dist/sources/coordinator.js';
import { readIdentityFile } from '../../../dist/sources/identity.js';
import { readReplacements } from '../../../dist/sources/page-replace.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { resolveContentRoot } from '../../../dist/sources/snapshots.js';
import { ensureBucket, openStore } from '../../../dist/store/index.js';
import { cleanupAll, dbIn, live, setup } from '../../publish/helpers.js';
import { makeSite } from '../../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../google-docs/loopback-google.js';
import { DriveTree, makeServiceAccount } from './helpers.js';

const lesson = (title) => `---\ntitle: ${title}\n---\n\n# ${title}\n\nText.\n`;
const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };
const RULES = [{ match: '{*}[{topic}]/{lang}.md', path: '/lessons/{topic}/{lang}' }];
const ledger = new HostLedger({ dir: null });
let ws, store, storeConfig, site, registry, server, restore, tree;

async function publishedPages() {
  const { ref, cr } = await live(store);
  const pages = Object.entries(cr.entries).map(([p, e]) => ({ page_id: e.page_id, path: p, channel: 'live', generation: ref.generation, current: true }));
  return { heads: { live: { channel: 'live', site_release: ref.site_release, generation: ref.generation }, preview: null }, pages };
}
const sync = () => syncSource(site, 'lessons', { registry, publishedPages, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env });
const boundIds = async () => Object.fromEntries((await readIdentityFile(site.dbPath, site.id)).bindings.filter((b) => b.source === 'lessons').map((b) => [b.native_id, b.page_id]));
const runtime = () => ({ logDetail: () => {}, siteSettings: async () => ({ ...site, store: storeConfig, missingCredentials: [], configFile: path.join(ws, 'foliwake.config.json') }) });
const replace = (input) => replacePage(runtime(), { id: site.id, privateValues: {} }, { site: site.id, ...input }, 'operator:test');
const failureOf = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error.coreError?.code ?? String(error));

before(async () => {
  const bucketDir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-replace-store-'));
  storeConfig = { endpoint: pathToFileURL(bucketDir).href, bucket: 'site' };
  const local = openStore(storeConfig);
  await ensureBucket(local);
  ({ ws, store } = await setup({ store: local }).then((ready) => (ready.publisher.close(), ready)));
  tree = new DriveTree({ '1. Полив [watering]/ru.md': lesson('Полив'), '2. Инструменты [tools]/ru.md': lesson('Инструменты') });
  const drive = (await import('./helpers.js')).makeDrive(tree, SA);
  server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
  restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
  const registryPath = path.join(ws, 'foliwake.plugins.json');
  await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
  registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
  const lessons = { id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings: { auth: 'service-account', folderId: tree.root, identity: 'file-id' }, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' }, mappings: RULES };
  const content = { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: './content' } };
  site = { ...makeSite({ dir: ws, registry, sources: [content, lessons] }), dbPath: dbIn(ws) };
});

after(async () => {
  restore?.();
  await server?.close();
  await cleanupAll();
});

test('page replace: plan, refusals, then the confirmed replacement keeps the page; the next sync reads the new file as it', async () => {
  assert.equal((await sync()).status, 'selected');
  const content = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages });
  try {
    const built = await buildSite({ cwd: content.root, contentRoot: content.root, mapper: content.mapper });
    const publisher = await createPublisher({ store, dbPath: dbIn(ws), cwd: ws, contentRoot: content.root, sourceRoots: content.sourceRoots, mapper: content.mapper, site: 'test', settleDelayMs: 5 });
    try {
      assert.ok(['committed', 'done'].includes((await publisher.publish({ requestedBy: 'test', pages: built.pages.map((p) => p.id) })).state));
    } finally {
      publisher.close();
    }
  } finally {
    await content.dispose();
  }
  const oldFile = tree.idOf('2. Инструменты [tools]/ru.md');
  const pageId = (await boundIds())[oldFile];
  const liveBefore = (await live(store)).cr.entries['/lessons/tools/ru'];

  // Deleted, and uploaded into another folder: another path, so the sync binds a new page and replaces nothing.
  tree.trash('2. Инструменты [tools]/ru.md');
  const newFile = tree.add('5. Инструменты v2 [tools-v2]/ru.md', lesson('Инструменты v2'));
  const synced = await sync();
  assert.equal(synced.status, 'selected', `${synced.code}: ${synced.message}`);
  assert.ok(!synced.diagnostics.some((d) => d.code === 'SOURCE_PAGE_REPLACED'));
  const interim = (await boundIds())[newFile];
  assert.notEqual(interim, pageId);

  // The plan changes nothing.
  const planned = await replace({ path: '/lessons/tools/ru', with: newFile, confirm: false });
  assert.equal(planned.applied, false);
  assert.deepEqual(planned.plan, {
    pageId,
    path: '/lessons/tools/ru',
    channels: ['live'],
    source: 'lessons',
    from: { nativeId: oldFile, document: null, present: false },
    to: { nativeId: newFile, document: '5. Инструменты v2 [tools-v2]/ru.md', path: '/lessons/tools-v2/ru' },
    drops: interim,
  });
  assert.deepEqual(planned.warnings.map((w) => w.code), ['PAGE_REPLACE_MOVES']);
  assert.equal((await boundIds())[newFile], interim, 'a plan binds nothing');

  // Refusals: nothing published at the path, an item the source does not have, a plan that changed.
  assert.equal(await failureOf(replace({ path: '/lessons/nope/ru', with: newFile, confirm: false })), 'PAGE_NOT_FOUND');
  assert.equal(await failureOf(replace({ path: '/lessons/tools/ru', with: 'no-such-file', confirm: false })), 'PAGE_REPLACE_ITEM_UNKNOWN');
  assert.equal(await failureOf(replace({ path: '/lessons/tools/ru', with: newFile, confirm: true, expect: { pageId, from: 'another-file' } })), 'PAGE_REPLACE_CHANGED');

  const applied = await replace({ path: '/lessons/tools/ru', with: newFile, confirm: true, expect: { pageId, from: oldFile } });
  assert.equal(applied.applied, true);
  const bound = await boundIds();
  assert.equal(bound[newFile], pageId);
  assert.equal(bound[oldFile], undefined);
  const db = new DatabaseSync(site.dbPath);
  try {
    assert.deepEqual(
      readReplacements(db, site.id).map((r) => [r.page_id, r.old_native_id, r.new_native_id, r.new_document, r.dropped_page_id, r.reason, r.replaced_by]),
      [[pageId, oldFile, newFile, '5. Инструменты v2 [tools-v2]/ru.md', interim, 'command', 'operator:test']],
    );
  } finally {
    db.close();
  }
  assert.deepEqual((await live(store)).cr.entries['/lessons/tools/ru'], liveBefore, 'live is unchanged');

  // The next sync reads the new file as the old page (its page id changed, so it is read again).
  const after = await sync();
  assert.equal(after.status, 'selected', `${after.code}: ${after.message}`);
  assert.deepEqual(after.items.filter((i) => i.native_id === newFile).map((i) => [i.page_id, i.path]), [[pageId, '/lessons/tools-v2/ru']]);
});
