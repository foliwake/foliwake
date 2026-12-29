// The check right before a reference write that no release brings back a page of a source taken out for good
// (src/publish/retired-pages.ts), also when recovery sends an interrupted commit again. The ledger is written here by
// hand: the page `help` belongs to the source `old`.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { ensureIdentityTables } from '../../dist/sources/identity.js';
import { ensureDbInstance } from '../../dist/sources/provenance.js';
import { retireSource } from '../../dist/sources/retirement.js';
import { cleanupAll, dbIn, helpPage, live, open, setup, writeContent } from './helpers.js';

after(cleanupAll);

const SITE = 'test';
const COMMITTED = ['committed', 'done'];
const now = () => new Date();

const pagesOf = async (store) => Object.values((await live(store)).cr.entries).map((entry) => entry.page_id);

function change(ws, work) {
  const db = new DatabaseSync(dbIn(ws));
  try {
    ensureIdentityTables(db, SITE);
    work(db);
  } finally {
    db.close();
  }
}

const own = (ws) =>
  change(ws, (db) =>
    db
      .prepare("INSERT INTO page_ledger VALUES (?, 'help', 'old', 'doc:help', 'bound', NULL, NULL, NULL, 0, 't', 't')")
      .run(SITE),
  );
const retire = (ws) =>
  change(ws, (db) => retireSource(db, SITE, { source: 'old', plugin: 'fixture-pages', by: 't' }, now));

test('its page is not published; live as it was, it stays beside other pages, and can be rolled back to', async () => {
  const { ws, store, publisher } = await setup({ site: SITE });
  await writeContent(ws, 'help.md', helpPage('First.'));
  own(ws);
  const publish = (...pages) => publisher.publish({ pages, requestedBy: 't' });
  const first = await publish('help');
  assert.ok(COMMITTED.includes(first.state), JSON.stringify(first));
  await publisher.unpublish({ pages: ['help'], requestedBy: 't' });
  retire(ws);

  const refused = await publish('help');
  assert.deepEqual([refused.state, refused.code], ['failed', 'PUBLISH_SOURCE_RETIRED']);
  assert.ok(!(await pagesOf(store)).includes('help'));

  const back = await publisher.rollback({ to: first.siteRelease, requestedBy: 't' });
  assert.ok(COMMITTED.includes(back.state), JSON.stringify(back));
  const beside = await publish('questions');
  assert.ok(COMMITTED.includes(beside.state), JSON.stringify(beside));
  assert.ok((await pagesOf(store)).includes('help'), 'it is live as it was');

  await writeContent(ws, 'help.md', helpPage('Second.'));
  assert.equal((await publish('help')).code, 'PUBLISH_SOURCE_RETIRED', 'and is not edited');
  const off = await publisher.unpublish({ pages: ['help'], requestedBy: 't' });
  assert.ok(COMMITTED.includes(off.state), JSON.stringify(off));
  publisher.close();
});

test('a commit that stopped before its reference write is not sent by recovery', async () => {
  const { ws, store, publisher } = await setup({ site: SITE });
  publisher.close();
  await writeContent(ws, 'help.md', helpPage('First.'));
  own(ws);
  const crash = new Error('the process stopped');
  const hooks = {
    beforeCas() {
      throw crash;
    },
  };
  const stopping = await open(ws, store, { site: SITE, hooks });
  await assert.rejects(stopping.publish({ pages: ['help'], requestedBy: 't' }), crash);
  stopping.close();
  // Written past the check of the removal, which refuses while an operation is unfinished.
  retire(ws);
  const next = await open(ws, store, { site: SITE });
  const { operations } = await next.recover();
  assert.deepEqual(
    operations.map(({ state, code }) => [state, code]),
    [['failed', 'PUBLISH_SOURCE_RETIRED']],
  );
  assert.ok(!(await pagesOf(store)).includes('help'));
  next.close();
});

/** The site after `publish` of `help`, verified, and then its record is lost: the store answers as if it had none. */
async function withLostRecord(work) {
  const { ws, store, publisher } = await setup({ site: SITE });
  change(ws, (db) => ensureDbInstance(db, SITE));
  await writeContent(ws, 'help.md', helpPage('First.'));
  const first = await publisher.publish({ pages: ['help'], requestedBy: 't' });
  assert.ok(COMMITTED.includes(first.state), JSON.stringify(first));
  publisher.close();
  const { ref } = await live(store);
  change(ws, (db) =>
    db.prepare("INSERT INTO ledger_heads VALUES (?, 'live', ?, ?, 't')").run(SITE, ref.site_release, ref.generation),
  );
  const lost = `provenance/${first.siteRelease}.json`;
  assert.equal((await store.get(lost)).status, 'ok');
  const damaged = { ...store, get: async (key) => (key === lost ? { status: 'missing' } : store.get(key)) };
  await work({ ws, store, damaged });
}

const isRefused = ({ state, code, message }) => {
  assert.deepEqual([state, code], ['failed', 'SOURCE_PROVENANCE_MISSING']);
  assert.match(message, /restore it from a backup of the bucket.*foliwake site reset-storage/s);
};

test('no release stands on one that lost its provenance record, also not one that recovery sends again', async () => {
  await withLostRecord(async ({ ws, store, damaged }) => {
    const publisher = await open(ws, damaged, { site: SITE });
    const before = await live(store);
    isRefused(await publisher.unpublish({ pages: ['help'], requestedBy: 't' }));
    isRefused(await publisher.rollback({ to: before.sr.parent, requestedBy: 't' }));
    publisher.close();

    const crash = new Error('the process stopped');
    const hooks = { beforeCas: () => Promise.reject(crash) };
    const stopping = await open(ws, store, { site: SITE, hooks });
    await assert.rejects(stopping.unpublish({ pages: ['help'], requestedBy: 't' }), crash);
    stopping.close();
    const next = await open(ws, damaged, { site: SITE });
    const { operations } = await next.recover();
    assert.equal(operations.length, 1);
    isRefused(operations[0]);
    next.close();
    assert.equal((await live(store)).ref.site_release, before.ref.site_release);
  });
});

test('a release from before there were records needs none', async () => {
  const { ws, store, publisher } = await setup({ site: SITE });
  change(ws, (db) => ensureDbInstance(db, SITE)); // from here on this database writes records
  const base = (await live(store)).ref.site_release;
  assert.equal((await store.get(`provenance/${base}.json`)).status, 'missing');
  change(ws, (db) => db.prepare("INSERT INTO ledger_heads VALUES (?, 'live', ?, 1, 't')").run(SITE, base));
  await writeContent(ws, 'help.md', helpPage('First.'));
  const first = await publisher.publish({ pages: ['help'], requestedBy: 't' });
  assert.ok(COMMITTED.includes(first.state), JSON.stringify(first));
  publisher.close();
});

test('a database without an identity still reads the retirement a release names', async () => {
  const { ws, store, publisher } = await setup({ site: SITE });
  await writeContent(ws, 'help.md', helpPage('First.'));
  const first = await publisher.publish({ pages: ['help'], requestedBy: 't' });
  publisher.close();
  const named = `provenance/${first.siteRelease}.json`;
  const body = Buffer.from(JSON.stringify({ retired_sources: ['old'] }));
  const naming = { ...store, get: async (key) => (key === named ? { status: 'ok', body } : store.get(key)) };
  const next = await open(ws, naming, { site: SITE });
  const refused = await next.unpublish({ pages: ['help'], requestedBy: 't' });
  assert.deepEqual([refused.state, refused.code], ['failed', 'SOURCE_RETIREMENT_LOST']);
  next.close();
});
