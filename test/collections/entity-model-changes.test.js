// Model and config changes against live pages (structured-content.md §6.8). Code promotion and code rollback keep
// entries as they are and warn. A migration preview builds each page from its own bound versions when the new rules
// can read them; otherwise it reads the table again under the new code and lists the page, and its commit binds
// exactly what the preview bound. A reference to a collection the code no longer has is an error when previewed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { deployGates } from '../../dist/core/code/deploy.js';
import { codeOf, collection, done, preparedCode, previewed, publishReviewed, READY, T } from './entity-site.js';
import { DATED, DATED_ROWS, migrationTo, publishedSite, UNDATED, warningsOf } from './model-change-site.js';

test('code promotion and code rollback keep live entries and warn about changed rules', T, async () => {
  const { site, live } = await publishedSite();
  try {
    const entry = await site.live('history');
    const undated = await preparedCode(site, { model: UNDATED }, 'year no longer public');
    const promoted = await site.publisher.promoteCode({ codeRelease: undated, requestedBy: 'test' });
    done(promoted);
    const [warned] = warningsOf(promoted, 'COLLECTION_CONFIG_CHANGED');
    assert.equal(warned?.block, 'events', JSON.stringify(promoted));
    assert.deepEqual([warned.page_count, warned.pages], [1, ['history']]);
    assert.match(warned.message, /The fields "year" are not public in it/);
    assert.deepEqual(await site.live('history'), entry, 'the entry is kept, its HTML included');
    const narrowed = await preparedCode(site, { model: DATED, config: collection({ rows: READY }) }, 'ready only');
    const again = await site.publisher.promoteCode({ codeRelease: narrowed, requestedBy: 'test' });
    done(again);
    assert.equal(warningsOf(again, 'COLLECTION_CONFIG_CHANGED').length, 1, JSON.stringify(again));
    const rolledBack = await site.publisher.rollbackCode({ to: live, requestedBy: 'test' });
    done(rolledBack);
    assert.deepEqual(warningsOf(rolledBack, 'COLLECTION_CONFIG_CHANGED'), [], 'the rules the page was bound under');
    assert.deepEqual(await site.live('history'), entry, 'code rollback keeps the entry');
  } finally {
    await site.close();
  }
});

test('a migration preview builds a page from its own bound version when the new rules can read it', T, async () => {
  const { site } = await publishedSite();
  try {
    const entry = await site.live('history');
    await site.writeRows(DATED_ROWS.map((row) => ({ ...row, title: `${row.title}, edited since` })));
    const prepared = await migrationTo(site, { model: UNDATED }, 'year no longer public');
    assert.deepEqual(warningsOf(prepared, 'COLLECTION_NEEDS_SYNC'), [], JSON.stringify(prepared));
    assert.deepEqual((await site.publisher.reviewMigration(prepared.siteRelease)).dataRefreshed, []);
    const preview = await site.preview('history');
    assert.deepEqual(preview.metadata.entities.versions, entry.metadata.entities.versions, 'the live version');
    const html = await site.body(preview, 'preview/');
    assert.match(html, />Queensland<\/span>/);
    assert.doesNotMatch(html, /edited since|title="1859"/, 'no row read again, no field the new code keeps private');
    done(await site.publisher.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' }));
    assert.deepEqual((await site.live('history')).metadata.entities, preview.metadata.entities);
  } finally {
    await site.close();
  }
});

test('a field made public needs a sync: the page is read again under the new code and listed', T, async () => {
  const { site } = await publishedSite({ model: UNDATED });
  try {
    const bound = (await site.live('history')).metadata.entities;
    const prepared = await migrationTo(site, { model: DATED }, 'year public again');
    const [listed] = warningsOf(prepared, 'COLLECTION_NEEDS_SYNC');
    assert.equal(listed?.block, 'events', JSON.stringify(prepared));
    assert.deepEqual(listed.pages, ['history']);
    assert.match(listed.message, /the field "year" is made public/);
    assert.match(listed.message, /data updated/);
    // An automatic release holds: a person reviews the data read again; the preview stays for a manual release.
    const review = await site.publisher.reviewMigration(prepared.siteRelease);
    assert.deepEqual(review.dataRefreshed, [{ collection: 'events', pages: ['history'] }]);
    const input = { rev: 'x', codeRelease: prepared.codeRelease, previewRelease: prepared.siteRelease };
    const gates = deployGates(input, await site.publisher.previewVersion(), review, (text) => text);
    assert.equal(gates.find((g) => g.gate === 'data')?.ok, false, JSON.stringify(gates));
    const preview = await site.preview('history');
    assert.notEqual(preview.metadata.entities.versions.events, bound.versions.events, 'a version of the new code');
    assert.match(await site.body(preview, 'preview/'), /title="1859">Queensland</);
    // A table edit after the review: the commit carries the reviewed entry, never a version no one previewed.
    await site.writeRows(DATED_ROWS.map((row) => ({ ...row, title: `${row.title}, edited since` })));
    done(await site.publisher.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' }));
    const live = await site.live('history');
    assert.deepEqual(live.metadata.entities, preview.metadata.entities);
    assert.equal(live.body, preview.body);
  } finally {
    await site.close();
  }
});

test('a removed collection: promotion warns, and previewing a page that shows it is an error', T, async () => {
  const { site } = await publishedSite();
  try {
    const entry = await site.live('history');
    await site.workspace.git('rm', '-q', 'collections/events.json');
    await site.workspace.commit('no events');
    const prepared = await site.publisher.prepareCode({ requestedBy: 'test' });
    done(prepared);
    const promoted = await site.publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
    done(promoted);
    const [warned] = warningsOf(promoted, 'COLLECTION_CONFIG_CHANGED');
    assert.match(warned?.message ?? '', /has no collection "events"; 1 live page/, JSON.stringify(promoted));
    assert.deepEqual(await site.live('history'), entry);
    const refused = await site.publisher.publish({ pages: ['history'], requestedBy: 'test' });
    assert.equal(codeOf(refused), 'PUBLISH_CONTENT_INVALID', JSON.stringify(refused));
    const codes = (refused.error?.diagnostics ?? refused.diagnostics ?? []).map((d) => d.code);
    assert.ok(codes.includes('COLLECTION_REMOVED'), JSON.stringify(refused));
    assert.deepEqual(await site.live('history'), entry, 'never plain code: live is unchanged');
  } finally {
    await site.close();
  }
});

test('a code rollback to rules the live version cannot answer keeps the entry and warns', T, async () => {
  const { site, live } = await publishedSite();
  try {
    const narrowed = await preparedCode(site, { model: DATED, config: collection({ rows: READY }) }, 'ready only');
    done(await site.publisher.promoteCode({ codeRelease: narrowed, requestedBy: 'test' }));
    done(await publishReviewed(site, ['history'], await previewed(site)));
    const entry = await site.live('history');
    const rolledBack = await site.publisher.rollbackCode({ to: live, requestedBy: 'test' });
    done(rolledBack);
    const [warned] = warningsOf(rolledBack, 'COLLECTION_CONFIG_CHANGED');
    assert.equal(warned?.block, 'events', JSON.stringify(rolledBack));
    assert.deepEqual([warned.page_count, warned.pages], [1, ['history']]);
    assert.match(warned.message, /changes the model or rules of collection "events"/);
    const bytes = (value) => Buffer.from(JSON.stringify(value));
    assert.deepEqual(bytes(await site.live('history')), bytes(entry), 'the entry is kept byte for byte');
  } finally {
    await site.close();
  }
});

test('a mapping change alone warns at promotion; the rules are equal', T, async () => {
  const { site } = await publishedSite();
  try {
    const entry = await site.live('history');
    const config = collection({ fields: { title: 'name' } });
    const remapped = await preparedCode(site, { model: DATED, config }, 'title read from another column');
    const promoted = await site.publisher.promoteCode({ codeRelease: remapped, requestedBy: 'test' });
    done(promoted);
    const warned = warningsOf(promoted, 'COLLECTION_CONFIG_CHANGED');
    assert.equal(warned.length, 1, JSON.stringify(promoted));
    assert.match(warned[0].message, /reads collection "events" from other columns or another table; 1 live page/);
    assert.deepEqual(warned[0].pages, ['history']);
    assert.deepEqual(await site.live('history'), entry);
  } finally {
    await site.close();
  }
});
