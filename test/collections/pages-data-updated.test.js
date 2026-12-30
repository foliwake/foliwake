// "Data updated" on the Pages answers (structured-content.md §6.6): the preview's pages whose data from collections
// changed since their preview are marked on their rows and counted by their folders; a site without the setting
// marks nothing; a page whose uses record is gone is marked, as it cannot be published as it is.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { folderReading } from '../../dist/collections/reading.js';
import { dataUpdatedPages } from '../../dist/core/pages/data-updated.js';
import { buildFolders } from '../../dist/core/pages/folders.js';
import { pageRows } from '../../dist/core/pages/page-rows.js';
import { readRefs, readSide } from '../../dist/core/pages/release-sides.js';
import { done, entitySite, hidingStore, previewed, ROWS, T } from './entity-site.js';

const PAGES = { qld: 'In `events:qld-1859` it began.', nsw: 'In `events:nsw-1788` it began.', plain: 'Plain.' };

async function previewSide(site) {
  const refs = await readRefs(site.store);
  return readSide(site.store, 'preview', refs.preview);
}

/** The settings of the site as the release view gets them: one folder of files. */
const countedSite = ({ cwd, file }) => ({
  id: 'test',
  dbPath: path.join(cwd, '.foliwake', 'publisher.sqlite'),
  stateDir: path.join(cwd, '.foliwake'),
  collections: true,
  cache: { provider: 'none' },
  sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: file('content') } }],
});

function rowsOf(side, dataUpdated) {
  const none = new Set();
  const facts = { preview: side, live: null, chrome: null, sourceOf: () => null, edited: none, dataUpdated };
  return pageRows(facts);
}

test('the rows of the Pages answers carry "data updated" and their folders count it', T, async () => {
  const site = await entitySite({ pages: PAGES });
  try {
    await previewed(site);
    const reading = folderReading(site.workspace.file('content'));
    const unchanged = await dataUpdatedPages(reading, site.store, await previewSide(site));
    const { now } = unchanged;
    assert.deepEqual([...now.keys()], ['events']);
    assert.deepEqual(unchanged, { known: true, keep: true, pages: new Set(), now, unread: new Set() });

    await site.writeRows(ROWS.map((row) => (row.id === 'qld-1859' ? { ...row, title: 'Queensland!' } : row)));
    const side = await previewSide(site);
    const updated = await dataUpdatedPages(reading, site.store, side);
    assert.notEqual(updated.now.get('events'), now.get('events'));
    const marked = { pages: new Set(['qld']), now: updated.now, unread: new Set() };
    assert.deepEqual(updated, { known: true, keep: true, ...marked });
    const rows = rowsOf(side, updated.pages);
    assert.deepEqual(
      rows.filter((row) => row.dataUpdated).map((row) => row.id),
      ['qld'],
    );
    assert.equal(buildFolders(rows).get('/').summary.dataUpdated, 1);

    const none = { pages: new Set(), now: new Map(), unread: new Set() };
    assert.deepEqual(await dataUpdatedPages(null, site.store, side), { known: true, keep: true, ...none });
  } finally {
    await site.close();
  }
});

test('a page whose uses record is gone is marked; the others are compared as usual', T, async () => {
  const site = await entitySite({ pages: PAGES });
  try {
    await previewed(site);
    const side = await previewSide(site);
    const { store, hidden } = hidingStore(site.store);
    const hex = side.entries.get('nsw').bound.entities.uses.slice('sha256:'.length);
    hidden.add(`bindings/v1/entities/uses/${hex}.json`);
    const reading = folderReading(site.workspace.file('content'));
    const updates = await dataUpdatedPages(reading, store, side);
    const gone = { pages: new Set(['nsw']), unread: new Set(['nsw']), now: updates.now };
    assert.deepEqual(updates, { known: true, keep: true, ...gone });
  } finally {
    await site.close();
  }
});

test(
  'a kept view is dropped when its data marks could not be told, so the next request builds it again',
  T,
  async () => {
    const { forgetKept, keptOr } = await import('../../dist/core/pages/view-cache.js');
    const runtime = {};
    let builds = 0;
    const build = async () => ({ dataKnown: ++builds > 1 });
    const first = await keptOr(runtime, 'site', 'key', build);
    assert.equal(first.dataKnown, false);
    forgetKept(runtime, 'site', 'key');
    assert.equal((await keptOr(runtime, 'site', 'key', build)).dataKnown, true);
    assert.equal((await keptOr(runtime, 'site', 'key', build)).dataKnown, true, 'a whole view is kept');
    assert.equal(builds, 2);
  },
);

test(
  'a table that fails for a while: its marks are answered, never kept; restored, the same key reads true',
  T,
  async () => {
    const { forgetKept, keptOr } = await import('../../dist/core/pages/view-cache.js');
    const { keepsView } = await import('../../dist/core/pages/view.js');
    const { rename } = await import('node:fs/promises');
    const site = await entitySite({ pages: PAGES });
    try {
      await previewed(site);
      const reading = folderReading(site.workspace.file('content'));
      const side = await previewSide(site);
      const runtime = {};
      const key = JSON.stringify([side.release, null, {}]); // unchanged refs and selections throughout
      const read = async () => {
        const view = await keptOr(runtime, 'site', key, async () => {
          const data = await dataUpdatedPages(reading, site.store, side);
          return { dataKnown: data.known, dataKeep: data.keep, pages: data.pages };
        });
        if (!keepsView(view)) forgetKept(runtime, 'site', key);
        return view;
      };
      const table = site.workspace.file('content/data/events.json');
      await rename(table, `${table}.away`);
      const failing = await read();
      assert.deepEqual(failing, { dataKnown: true, dataKeep: false, pages: new Set(['nsw', 'qld']) });
      await rename(`${table}.away`, table);
      const restored = await read();
      assert.deepEqual(restored, { dataKnown: true, dataKeep: true, pages: new Set() }, 'not the failed answer');
      assert.equal(await read(), restored, 'a view of derived collections is kept');
    } finally {
      await site.close();
    }
  },
);

test('the release view counts a page anew while its uses record is gone: right again once it is back', T, async () => {
  const { updatedPages } = await import('../../dist/admin/release-data-updated.js');
  const site = await entitySite({ pages: PAGES });
  try {
    const result = await site.publisher.preview({ requestedBy: 'test', inputs: {} });
    done(result);
    const preview = result.siteRelease;
    const { store, hidden } = hidingStore(site.store);
    const uses = (await previewSide(site)).entries.get('nsw').bound.entities.uses.slice('sha256:'.length);
    const settings = countedSite(site.workspace);
    const runtime = {};
    const time = () => ({ signal: new AbortController().signal, endsAt: performance.now() + 30_000 });
    const count = () => updatedPages({ runtime, site: settings, store }, { preview, live: null }, time());

    hidden.add(`bindings/v1/entities/uses/${uses}.json`);
    assert.deepEqual(await count(), ['nsw']);
    hidden.clear();
    assert.deepEqual(await count(), []);
  } finally {
    await site.close();
  }
});
