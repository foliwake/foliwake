// Reviewed publication of bound pages (structured-content.md §6.7): a page goes live built from the versions its
// reviewed entry names, never from the newest. A table edit after the preview changes nothing; a selected preview
// keeps each page's own binding; a deleted entity under a partial publish keeps the other page live (§5.4); a full
// rollback brings entries back with their bindings; a source that is gone does not stop a reviewed publication; a
// version that is gone before the live write refuses it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { test } from 'node:test';

import { readCodeCollections } from '../../dist/collections/code-configs.js';
import { pageDataUpdated } from '../../dist/collections/data-updated.js';
import { loadPageEntities } from '../../dist/collections/page-entities.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { codeOf, done, entitySite, hidingStore, page, previewed, publishReviewed, ROWS, T } from './entity-site.js';

const QLD = 'In `events:qld-1859` it began.';
const NSW = 'In `events:nsw-1788` it began.';
const renamed = (id, title) => ROWS.map((row) => (row.id === id ? { ...row, title } : row));

/** The current entities of the live code, read from the working folder, for "data updated". */
async function entitiesNow(site) {
  const live = await site.json('refs/live.json');
  const sr = await site.json(`site-releases/${live.site_release}.json`);
  const code = await readCodeCollections(site.store, sr.code_release);
  return loadPageEntities(code, folderTables(site.workspace.file('content')), 'en');
}

test('a table edit between preview and publication changes nothing that goes live', T, async () => {
  const site = await entitySite({ pages: { history: QLD } });
  try {
    const reviewed = await previewed(site);
    const previewEntry = await site.preview('history');
    await site.writeRows(renamed('qld-1859', 'Queensland, edited after the review'));
    done(await publishReviewed(site, ['history'], reviewed));
    const live = await site.live('history');
    assert.deepEqual(live.metadata.entities, previewEntry.metadata.entities, 'the reviewed binding, byte for byte');
    assert.match(await site.body(live), />Queensland<\/span>/);
    assert.doesNotMatch(await site.body(live), /edited/);
  } finally {
    await site.close();
  }
});

test('source offline: a reviewed page publishes from its stored versions; an unreviewed one cannot', T, async () => {
  const site = await entitySite({ pages: { history: QLD, other: NSW } });
  try {
    const reviewed = await previewed(site);
    await rm(site.workspace.file('content/data/events.json'));
    done(await publishReviewed(site, ['history'], reviewed));
    assert.match(await site.body(await site.live('history')), />Queensland<\/span>/);
    const unreviewed = await site.publisher.publish({ pages: ['other'], requestedBy: 'test' });
    assert.equal(codeOf(unreviewed), 'PUBLISH_CONTENT_INVALID', JSON.stringify(unreviewed));
  } finally {
    await site.close();
  }
});

test('a selected preview keeps each page its own binding; one publication builds both', T, async () => {
  const site = await entitySite({ pages: { a: QLD, b: NSW } });
  try {
    await previewed(site);
    const first = (await site.preview('a')).metadata.entities.versions.events;
    await site.writeRows(renamed('nsw-1788', 'New South Wales, renamed'));
    const selected = await previewed(site, ['b']);
    const second = (await site.preview('b')).metadata.entities.versions.events;
    assert.notEqual(second, first, 'b is bound to the version that holds its new title');
    done(await publishReviewed(site, ['a', 'b'], selected));
    assert.equal((await site.live('a')).metadata.entities.versions.events, first);
    assert.equal((await site.live('b')).metadata.entities.versions.events, second);
    assert.match(await site.body(await site.live('b')), />New South Wales, renamed<\/span>/);
  } finally {
    await site.close();
  }
});

test('a deleted entity under a partial publish: B stays live and flagged, A publishes (§5.4)', T, async () => {
  const site = await entitySite({ pages: { a: QLD, b: QLD } });
  try {
    done(await publishReviewed(site, ['a', 'b'], await previewed(site)));
    const liveB = await site.live('b');
    await site.writeRows(ROWS.filter((row) => row.id !== 'qld-1859'));
    for (const id of ['a', 'b']) {
      const update = await pageDataUpdated(site.store, await site.live(id), await entitiesNow(site));
      assert.deepEqual(update.removed, ['events:qld-1859'], `${id} is marked`);
    }
    const unchanged = await site.publisher.preview({ requestedBy: 'test' });
    assert.equal(unchanged.leftOut.find((p) => p.page === 'b').diagnostics[0].code, 'ENTITY_UNKNOWN');
    await site.workspace.write('content/a.md', page('a', NSW));
    const fixed = await previewed(site, ['a']);
    done(await publishReviewed(site, ['a'], fixed));
    assert.deepEqual(await site.live('b'), liveB, 'B keeps its live entry and the old binding');
    assert.match(await site.body(liveB), />Queensland<\/span>/);
    const oldVersion = liveB.metadata.entities.versions.events;
    assert.ok(await site.json(`collections/v1/versions/${oldVersion}.json`), 'the old version is retained');
    assert.ok((await site.publisher.bindingRoots()).keys.has(`collections/v1/versions/${oldVersion}.json`));
    const stillMarked = await pageDataUpdated(site.store, await site.live('b'), await entitiesNow(site));
    assert.deepEqual(stillMarked.removed, ['events:qld-1859']);
  } finally {
    await site.close();
  }
});

test('a full rollback restores entries with their bindings and resolves nothing', T, async () => {
  const site = await entitySite({ pages: { history: QLD } });
  try {
    done(await publishReviewed(site, ['history'], await previewed(site)));
    const first = await site.live('history');
    const { site_release: firstRelease } = await site.json('refs/live.json');
    await site.writeRows(renamed('qld-1859', 'Queensland, second'));
    done(await publishReviewed(site, ['history'], await previewed(site)));
    assert.notDeepEqual((await site.live('history')).metadata.entities, first.metadata.entities);
    await rm(site.workspace.file('content/data/events.json')); // nothing reads the table
    done(await site.publisher.rollback({ to: firstRelease, requestedBy: 'test' }));
    assert.deepEqual(await site.live('history'), first);
    assert.match(await site.body(first), />Queensland<\/span>/);
  } finally {
    await site.close();
  }
});

test('a bound version gone before the live write refuses the publication; nothing goes live', T, async () => {
  const { store, hidden } = hidingStore(createMemoryStore());
  const hooks = {
    afterPrepared: (intent) => {
      if (intent.kind !== 'content_publish') return; // after the preparation of the publication, before its CAS
      const versions = intent.snapshot?.[0]?.entry.metadata.entities?.versions ?? {};
      for (const id of Object.values(versions)) hidden.add(`collections/v1/versions/${id}.json`);
    },
  };
  const site = await entitySite({ pages: { history: QLD }, store, options: { hooks } });
  try {
    const refused = await publishReviewed(site, ['history'], await previewed(site));
    assert.equal(codeOf(refused), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(refused));
    assert.match(refused.message, /"history" \(the version of "events" it shows is no longer stored\)/);
    assert.equal(await site.live('history'), null);
  } finally {
    await site.close();
  }
});
