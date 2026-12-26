// Reviewed publication of bound pages while other code waits in preview (structured-content.md §6.7). The reviewed
// entry was built on the waiting code; publication builds the page on live code from the reviewed versions, after
// checking them against live code: their rules, and the mapping pinned in the preview evidence. Then the bindings
// digest is compared with the reviewed one, after preparation and before every live write.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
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
  T,
} from './entity-site.js';

const QLD = 'In `events:qld-1859` it began.';

/**
 * A migration preview on `code` that adds `history`, which is not live: only `side` is. So live pages bind nothing
 * and the waiting code may change rules (refused while live pages are bound to them). Returns the preview.
 */
async function migrated(site, code) {
  done(await site.publisher.publish({ pages: ['side'], requestedBy: 'test' }));
  const codeRelease = await preparedCode(site, code, 'the waiting code');
  const migration = await site.publisher.prepareMigration({ codeRelease, add: ['history'], requestedBy: 'test' });
  done(migration);
  return migration.siteRelease;
}

const SIDE = 'No references.';

/** Records which pages each preparation rendered (the `afterSnapshot` hook). */
function renderedLog() {
  const log = [];
  return { log, hooks: { afterSnapshot: ({ rendered }) => log.push(rendered) } };
}

test('pending code: waiting code admits a row live rows.when excludes: refused before rendering', T, async () => {
  const rows = [
    { id: 'qld-1859', title: 'Queensland', ready: true },
    { id: 'nsw-1788', title: 'New South Wales', ready: false },
  ];
  const { log, hooks } = renderedLog();
  const code = { config: collection({ rows: READY }) };
  const site = await entitySite({ pages: { history: QLD, side: SIDE }, rows, code, options: { hooks } });
  try {
    const reviewed = await migrated(site, { config: collection() });
    assert.match(await site.body(await site.preview('history'), 'preview/'), />Queensland<\/span>/);
    log.length = 0;
    const refused = await publishReviewed(site, ['history'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.match(refused.message, /the model or rules of "events" in the code that goes live differ/);
    assert.deepEqual(log, [], 'nothing was rendered');
    assert.equal(await site.live('history'), null);
  } finally {
    await site.close();
  }
});

/** Rows whose `ready` column and `reviewed` column disagree, for mappings that read one or the other. */
const TWO_COLUMNS = [
  { id: 'qld-1859', title: 'Queensland', ready: true, reviewed: true },
  { id: 'nsw-1788', title: 'New South Wales', ready: false, reviewed: true },
];
const FROM_REVIEWED = { config: collection({ rows: READY, fields: { ready: 'reviewed' } }) };

test(
  'pending code: equal rules with `ready` mapped to another column are refused by the pinned mapping',
  T,
  async () => {
    const code = { config: collection({ rows: READY }) };
    const site = await entitySite({ pages: { history: QLD, side: SIDE }, rows: TWO_COLUMNS, code });
    try {
      const reviewed = await migrated(site, FROM_REVIEWED);
      const refused = await publishReviewed(site, ['history'], reviewed);
      assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
      assert.match(refused.message, /the columns of "events" are mapped otherwise in the code that goes live/);
    } finally {
      await site.close();
    }
  },
);

test(
  'pending code: historical V, derived by live and again by waiting code under another mapping: refused',
  T,
  async () => {
    const before = [
      { id: 'qld-1859', title: 'Queensland', ready: true, reviewed: false },
      { id: 'nsw-1788', title: 'New South Wales', ready: false, reviewed: false },
    ];
    const site = await entitySite({
      pages: { history: QLD },
      rows: before,
      code: { config: collection({ rows: READY }) },
    });
    try {
      done(await publishReviewed(site, ['history'], await previewed(site)));
      const version = (await site.live('history')).metadata.entities.versions.events;
      // The cells move: live code would now take no row; the waiting code, reading `reviewed`, takes the same row.
      await site.writeRows(
        before.map((row) => (row.id === 'qld-1859' ? { ...row, ready: false, reviewed: true } : row)),
      );
      const codeRelease = await preparedCode(site, FROM_REVIEWED, 'ready read from reviewed');
      const migration = await site.publisher.prepareMigration({ codeRelease, requestedBy: 'test' });
      done(migration);
      assert.equal((await site.preview('history')).metadata.entities.versions.events, version, 'the same V');
      const derivations = site.store.keys().filter((key) => key.startsWith(`collections/v1/derivations/${version}/`));
      assert.ok(derivations.length >= 1, 'V has a derivation under the live mapping');
      const refused = await publishReviewed(site, ['history'], migration.siteRelease);
      assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
      assert.match(refused.message, /mapped otherwise/);
    } finally {
      await site.close();
    }
  },
);

test('pending code: a reference the review did not bind is an added occurrence, refused', T, async () => {
  const site = await entitySite({ pages: { history: `${QLD} Near \`places:brisbane\`.`, side: SIDE } });
  const places = { ...collection(), from: { path: 'data/places.json' } };
  places.rows = { acknowledge: 'every row of places is public' };
  try {
    await site.workspace.write('content/data/places.json', JSON.stringify([{ id: 'brisbane', title: 'Brisbane' }]));
    await site.workspace.write('collections/places.json', JSON.stringify(places));
    const withPlaces = await preparedCode(site, {}, 'places');
    done(await site.publisher.promoteCode({ codeRelease: withPlaces, requestedBy: 'test' }));
    // The waiting code has no `places`: the reviewed page binds `events` only, and shows `places:brisbane` as code.
    await site.workspace.git('rm', '-q', 'collections/places.json');
    const reviewed = await migrated(site, {});
    assert.deepEqual(Object.keys((await site.preview('history')).metadata.entities.versions), ['events']);
    const refused = await publishReviewed(site, ['history'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.match(refused.message, /would not show the entities and pictures the reviewed preview/);
  } finally {
    await site.close();
  }
});

test('pending code: a page as reviewed publishes on live code, also after a rebase', T, async () => {
  let racer = null;
  const hooks = { afterPrepared: async () => racer && (await racer().finally(() => (racer = null))) };
  const site = await entitySite({ pages: { history: QLD, side: SIDE, extra: SIDE }, options: { hooks } });
  const other = await site.another();
  try {
    const reviewed = await migrated(site, { config: collection({ fields: { title: 'title' } }) });
    racer = async () => done(await other.publish({ pages: ['extra'], requestedBy: 'test' }));
    done(await publishReviewed(site, ['history'], reviewed));
    assert.equal(racer, null, 'the other publication ran between the preparation and the CAS');
    const entry = await site.live('history');
    assert.deepEqual(entry.metadata.entities, (await site.preview('history')).metadata.entities);
    assert.ok(await site.live('extra'), 'the publication rebased over the other change');
  } finally {
    other.close();
    await site.close();
  }
});

test('pending code: a bound object gone at the rebase refuses before that CAS', T, async () => {
  let racer = null;
  let lose = null;
  const hooks = {
    afterPrepared: async () => racer && (await racer().finally(() => (racer = null))),
    beforeCas: (intent) => intent.kind === 'content_publish' && lose?.(intent),
  };
  const { store, hidden } = hidingStore(createMemoryStore());
  const site = await entitySite({ pages: { history: QLD, side: SIDE, extra: SIDE }, store, options: { hooks } });
  const other = await site.another();
  try {
    const reviewed = await migrated(site, { config: collection({ fields: { title: 'title' } }) });
    racer = async () => done(await other.publish({ pages: ['extra'], requestedBy: 'test' }));
    lose = (intent) => {
      const { uses } = intent.snapshot[0].entry.metadata.entities;
      hidden.add(`bindings/v1/entities/uses/${uses.slice('sha256:'.length)}.json`);
    };
    const refused = await publishReviewed(site, ['history'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(refused));
    assert.equal(await site.live('history'), null, 'nothing of it went live');
  } finally {
    other.close();
    await site.close();
  }
});
