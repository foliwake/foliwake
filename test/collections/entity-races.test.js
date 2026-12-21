// Races and recovery of bound pages (structured-content.md §6.7, §6.8). A migration commit may not replace a page
// that live bound since the migration was prepared with an older binding, nor bind a version its preview did not.
// A replayed version is checked against the credential values of now. A publication that rebases onto code with
// other rules is refused. An unknown commit is resolved with the same checks as a first attempt.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import {
  codeOf,
  collection,
  done,
  entitySite,
  hidingStore,
  preparedCode,
  previewed,
  publishReviewed,
  READY,
  ROWS,
  T,
  writeCode,
} from './entity-site.js';

const QLD = 'In `events:qld-1859` it began.';
const SIDE = 'No references.';
const renamed = (title) => ROWS.map((row) => (row.id === 'qld-1859' ? { ...row, title } : row));

/** A migration on `code` that adds `history` while only `side` is live; returns its preview release. */
async function migration(site, code) {
  done(await site.publisher.publish({ pages: ['side'], requestedBy: 'test' }));
  const codeRelease = await preparedCode(site, code, 'the migration code');
  const prepared = await site.publisher.prepareMigration({ codeRelease, add: ['history'], requestedBy: 'test' });
  done(prepared);
  return prepared.siteRelease;
}

const commit = (site, preview) => site.publisher.commitMigration({ preview, requestedBy: 'test' });

test('a migration commit does not replace a newer live binding of the same source', T, async () => {
  const site = await entitySite({ pages: { history: QLD, side: SIDE } });
  try {
    const preview = await migration(site, { config: collection({ fields: { title: 'title' } }) });
    await site.writeRows(renamed('Queensland, published since'));
    done(await site.publisher.publish({ pages: ['history'], requestedBy: 'test' }));
    const live = await site.live('history');
    const refused = await commit(site, preview);
    assert.equal(codeOf(refused), 'PUBLISH_SUPERSEDED', JSON.stringify(refused));
    assert.match(refused.message, /does not hold those changes: history/);
    assert.deepEqual(await site.live('history'), live);
  } finally {
    await site.close();
  }
});

test('a migration commit binds no version its preview did not: a page bound on live since is refused', T, async () => {
  const site = await entitySite({ pages: { history: QLD, side: SIDE } });
  try {
    const preview = await migration(site, { config: collection({ rows: READY }) });
    done(await site.publisher.publish({ pages: ['history'], requestedBy: 'test' }));
    const live = await site.live('history');
    assert.notDeepEqual(live.metadata.entities, (await site.preview('history')).metadata.entities);
    const refused = await commit(site, preview);
    assert.equal(codeOf(refused), 'PUBLISH_SUPERSEDED', JSON.stringify(refused));
    assert.match(refused.message, /does not hold those changes: history/);
    assert.deepEqual(await site.live('history'), live, 'live keeps the version it published');
  } finally {
    await site.close();
  }
});

test('a credential found in a replayed version refuses the page, also with its table gone', T, async () => {
  const secrets = [];
  const site = await entitySite({ pages: { history: QLD }, rows: renamed('Queensland tok-9f8e7d1c'), secrets });
  try {
    const reviewed = await previewed(site);
    await rm(site.workspace.file('content/data/events.json'));
    secrets.push('tok-9f8e7d1c'); // rotated in after the review
    const refused = await publishReviewed(site, ['history'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_CONTENT_INVALID', JSON.stringify(refused));
    const codes = (refused.error?.diagnostics ?? refused.diagnostics ?? []).map((d) => d.code);
    assert.ok(codes.includes('COLLECTION_SECRET'), JSON.stringify(refused));
    assert.ok(!JSON.stringify(refused).includes('tok-9f8e7d1c'), 'never the value');
    assert.equal(await site.live('history'), null);
  } finally {
    await site.close();
  }
});

test('a publication that rebases onto code whose rules exclude its row is refused', T, async () => {
  let racer = null;
  const hooks = { afterPrepared: async () => racer && (await racer().finally(() => (racer = null))) };
  const rows = ROWS.map((row) => (row.id === 'qld-1859' ? { ...row, ready: false } : row));
  const site = await entitySite({ pages: { history: QLD }, rows, options: { hooks } });
  const other = await site.another();
  try {
    await writeCode(site.workspace, { config: collection({ rows: READY }) });
    await site.workspace.commit('ready rows only');
    racer = async () => {
      const prepared = await other.prepareCode({ requestedBy: 'test' });
      done(prepared);
      done(await other.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' }));
    };
    const refused = await site.publisher.publish({ pages: ['history'], requestedBy: 'test' });
    assert.equal(racer, null, 'the promotion ran between the preparation and the CAS');
    assert.equal(codeOf(refused), 'PUBLISH_COLLECTION_RULES_CHANGED', JSON.stringify(refused));
    assert.equal(await site.live('history'), null);
  } finally {
    other.close();
    await site.close();
  }
});

/** A store whose next live CAS is lost before it lands, with the ref unreadable right after: commit_unknown. */
function losingNextCas(memory, kind) {
  let armed = false;
  const hooks = {
    beforeCas: (intent) => {
      if (!armed || intent.kind !== kind) return;
      armed = false;
      memory.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
      memory.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable' });
    },
  };
  return { hooks, arm: () => (armed = true) };
}

test('an unknown commit of a reviewed bound page is resolved and goes live as reviewed', T, async () => {
  const memory = createMemoryStore();
  const losing = losingNextCas(memory, 'content_publish');
  const site = await entitySite({ pages: { history: QLD }, store: memory, options: { hooks: losing.hooks } });
  try {
    const reviewed = await previewed(site);
    losing.arm();
    const unknown = await publishReviewed(site, ['history'], reviewed);
    assert.equal(unknown.state, 'commit_unknown', JSON.stringify(unknown));
    const report = await site.publisher.recover();
    assert.equal(report.operations[0].state, 'committed', JSON.stringify(report));
    assert.deepEqual((await site.live('history')).metadata.entities, (await site.preview('history')).metadata.entities);
  } finally {
    await site.close();
  }
});

test('an unknown migration commit whose write did not land is refused when a bound object is gone', T, async () => {
  const memory = createMemoryStore();
  const { store, hidden } = hidingStore(memory);
  const losing = losingNextCas(memory, 'site_migration');
  const site = await entitySite({ pages: { history: QLD, side: SIDE }, store, options: { hooks: losing.hooks } });
  try {
    const preview = await migration(site, { config: collection({ fields: { title: 'title' } }) });
    losing.arm();
    const unknown = await commit(site, preview);
    assert.equal(unknown.state, 'commit_unknown', JSON.stringify(unknown));
    const { uses } = (await site.preview('history')).metadata.entities;
    hidden.add(`bindings/v1/entities/uses/${uses.slice('sha256:'.length)}.json`);
    const report = await site.publisher.recover();
    const resolved = report.operations[0];
    assert.equal(resolved.state, 'failed', JSON.stringify(report));
    assert.equal(resolved.code, 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(report));
    assert.equal(await site.live('history'), null, 'live is unchanged');
  } finally {
    await site.close();
  }
});
