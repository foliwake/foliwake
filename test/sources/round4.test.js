// Provenance and identity on the real publisher (memory
// store), from the reviewer's e2e cases: transition-marker disagreement (B3),
// both markers lost (B2b, documented limit), a release without a record
// (B4: all preview/publish blocked, sync keeps the distinct code), manifests
// changed under their name (C, checked on read and before writing a record,
// also on rollback), legacy single folder + sync stays byte-identical (D),
// distinct sync codes for a foreign database and a stale backup, the
// record's generation, and the extra metadata addresses.
import assert from 'node:assert/strict';
import { cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { createPublisher } from '../../dist/publish/index.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { readIdentityFile } from '../../dist/sources/identity.js';
import { provenanceKey, storePagesReader } from '../../dist/sources/provenance.js';
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import { cleanupAll, dbIn, live, readJson, setup } from '../publish/helpers.js';
import { installPlugins, makeFolder, makeSite, markPublisherHistory, registryOf, removeDir, tempDir, writeFixturePages, writePage } from './helpers.js';

let deployment;
let registry;
before(async () => {
  deployment = await tempDir('round4-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await cleanupAll();
  await removeDir(deployment);
});
const local = (id, owns, root = `./${id}`) => ({ id, plugin: 'local-markdown', owns, settings: { root } });
const tampered = (store, change) => ({ ...store, get: async (key) => change(key, await store.get(key)) });
const isProvenanceKey = (k) => k.startsWith('provenance/') || k.startsWith('preview/provenance/');

// A multi-source site on a memory store with a published guides page (records written from then on).
async function multiSourceSite() {
  const { ws, store, publisher } = await setup();
  publisher.close();
  await makeFolder(path.join(ws, 'guides'), [{ file: 'g.md', id: 'g', pagePath: '/guides/g', title: 'G' }]);
  const site = { ...makeSite({ dir: ws, sources: [local('content', ['=/', '/help', '/questions'], './content'), local('guides', ['/guides'])], registry, id: 'local' }), dbPath: dbIn(ws) };
  const reader = (s = store) => storePagesReader(s, 'local');
  const pin = (s = store) => resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: reader(s) }).then(async (r) => {
    await r.dispose();
    return r;
  });
  const publish = async (names) => {
    const root = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: reader() });
    const ids = Object.fromEntries((await readIdentityFile(site.dbPath, 'local')).bindings.map((b) => [b.native_id, b.page_id]));
    const p = await createPublisher({ store, dbPath: dbIn(ws), cwd: ws, contentRoot: root.root, sourceRoots: root.sourceRoots, settleDelayMs: 20 });
    try {
      return await p.publish({ pages: names.map((n) => ids[n] ?? n), requestedBy: 'test' });
    } finally {
      p.close();
      await root.dispose();
    }
  };
  const rollbackWith = async (dbPath, to, s = store) => {
    const p = await createPublisher({ store: s, dbPath, cwd: ws, settleDelayMs: 20 });
    try {
      return await p.rollback({ to, requestedBy: 'test' });
    } finally {
      p.close();
    }
  };
  assert.equal((await publish(['home', 'help', 'questions', 'g'])).state, 'committed');
  return { ws, store, site, reader, pin, publish, rollbackWith };
}

describe('round 4: provenance transition, missing records, changed manifests', () => {
  test('B3: a store marker that disagrees with the database copy is invalid; B2b: both lost is the documented limit', async () => {
    const { store, site, pin } = await multiSourceSite();
    await pin();
    const moved = tampered(store, (k, r) => (k === 'provenance/transition.json' && r.status === 'ok' ? { ...r, body: Buffer.from(r.body.toString().replace(/"from_generation":\d+/, '"from_generation":999')) } : k.startsWith('provenance/sr_') ? { status: 'missing' } : r));
    await assert.rejects(pin(moved), (e) => e.code === 'SOURCE_PROVENANCE_INVALID' && /disagrees with this database's copy/.test(e.message));
    // Both copies gone (two independent losses): records are not required any more — the documented limit.
    const db = new DatabaseSync(site.dbPath);
    db.prepare("DELETE FROM source_meta WHERE key = 'provenance_from_live'").run();
    db.close();
    const bothGone = tampered(store, (k, r) => (k === 'provenance/transition.json' || k.startsWith('provenance/sr_') ? { status: 'missing' } : r));
    await pin(bothGone);
  });

  test('B4: a release without a record blocks all preview/publish of the site (delivery is not involved); sync keeps the distinct code', async () => {
    const { ws, store, site, pin, publish, rollbackWith } = await multiSourceSite();
    const prev = (await live(store)).sr.parent;
    // An identity-less database (an old engine or the wrong DB) commits a rollback: no record.
    const plain = await rollbackWith(path.join(ws, '.foliwake', 'plain.sqlite'), prev);
    assert.equal(plain.state, 'committed');
    assert.equal((await store.get(provenanceKey('live', (await live(store)).ref.site_release))).status, 'missing');
    await assert.rejects(pin(), (e) => e.code === 'SOURCE_PROVENANCE_MISSING' && /All preview and publish operations of this site are blocked/.test(e.message) && /no automatic recovery yet/.test(e.message));
    // A later rollback from the right database does not clear it (the bad release stays in the chain).
    assert.equal((await rollbackWith(dbIn(ws), (await live(store)).sr.parent)).state, 'committed');
    await assert.rejects(pin(), (e) => e.code === 'SOURCE_PROVENANCE_MISSING');
    await assert.rejects(publish(['help']), (e) => e.code === 'SOURCE_PROVENANCE_MISSING', 'even an ordinary publish without new ids');
    // Sync keeps the code.
    await writeFixturePages(path.join(ws, 'up'), { revision: 'r1', token: 'tok-v', items: [{ nativeId: 'f1', path: '/fx/f1', title: 'F', body: 'b' }] });
    const withFx = { ...makeSite({ dir: ws, sources: [...site.sources.map((s) => ({ id: s.id, plugin: s.plugin, owns: s.owns, settings: { root: s.settings.root } })), { id: 'fx', plugin: 'fixture-pages', owns: ['/fx'], settings: { file: './up/pages.json' }, credentials: { token: 'T' } }], registry, id: 'local' }), dbPath: dbIn(ws) };
    const synced = await syncSource(withFx, 'fx', { registry, env: { T: 'tok-v' }, publishedPages: storePagesReader(store, 'local') });
    assert.equal(synced.status, 'failed');
    assert.equal(synced.code, 'SOURCE_PROVENANCE_MISSING');
  });

  test('C: a manifest changed under its name is invalid on read and is never covered by a new record (also on rollback)', async () => {
    const { store, site, pin, publish, rollbackWith, ws } = await multiSourceSite();
    const v1 = await live(store);
    await writePage(path.join(ws, 'content'), 'help.md', { id: 'help', pagePath: '/help', title: 'Help 2' });
    assert.equal((await publish(['help'])).state, 'committed');
    await pin();
    const head = await live(store);
    const swap = (cr) => tampered(store, (k, r) => (k === `content-releases/${cr}.json` && r.status === 'ok' ? { ...r, body: Buffer.from(r.body.toString().replace('"help"', '"helq"')) } : r));
    await assert.rejects(pin(swap(head.sr.content_release)), (e) => e.code === 'SOURCE_PROVENANCE_INVALID' && /content-addressed name/.test(e.message));
    // An older, already verified release swapped: a rollback to it is refused before any CAS.
    const before = await readJson(store, 'refs/live.json');
    const result = await rollbackWith(dbIn(ws), v1.ref.site_release, swap(v1.sr.content_release)).catch((e) => e);
    assert.ok(result instanceof Error || result.state !== 'committed', 'the rollback did not commit');
    assert.deepEqual(await readJson(store, 'refs/live.json'), before, 'refs/live.json unchanged');
    void site;
  });

  test('the record generation must match the chain position', async () => {
    const { store, pin } = await multiSourceSite();
    const shifted = tampered(store, (k, r) => (k.startsWith('provenance/sr_') && r.status === 'ok' ? { ...r, body: Buffer.from(r.body.toString().replace(/"generation":(\d+)/, (_, g) => `"generation":${Number(g) + 5}`)) } : r));
    await assert.rejects(pin(shifted), (e) => e.code === 'SOURCE_PROVENANCE_INVALID' && /position in the chain/.test(e.message));
  });

  test('sync reports a foreign database and a restored older backup with their own codes', async () => {
    const { ws, store, site, publish } = await multiSourceSite();
    await writeFixturePages(path.join(ws, 'up'), { revision: 'r1', token: 'tok-v', items: [{ nativeId: 'f1', path: '/fx/f1', title: 'F', body: 'b' }] });
    const sources = [...site.sources.map((s) => ({ id: s.id, plugin: s.plugin, owns: s.owns, settings: { root: s.settings.root } })), { id: 'fx', plugin: 'fixture-pages', owns: ['/fx'], settings: { file: './up/pages.json' }, credentials: { token: 'T' } }];
    const sync = (dbPath) => syncSource({ ...makeSite({ dir: ws, sources, registry, id: 'local' }), dbPath }, 'fx', { registry, env: { T: 'tok-v' }, publishedPages: storePagesReader(store, 'local') });
    const otherDb = path.join(ws, '.foliwake', 'other.sqlite');
    await markPublisherHistory(otherDb);
    assert.equal((await sync(otherDb)).code, 'SOURCE_FOREIGN_STATE');
    const checkpoint = () => {
      const db = new DatabaseSync(dbIn(ws));
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.close();
    };
    checkpoint();
    const backup = path.join(ws, 'backup.sqlite');
    await cp(dbIn(ws), backup);
    await writePage(path.join(ws, 'guides'), 'h.md', { id: 'h', pagePath: '/guides/h', title: 'H' });
    assert.equal((await publish(['h'])).state, 'committed');
    checkpoint();
    await cp(backup, dbIn(ws));
    await rm(`${dbIn(ws)}-wal`, { force: true });
    await rm(`${dbIn(ws)}-shm`, { force: true });
    assert.equal((await sync(dbIn(ws))).code, 'SOURCE_STATE_STALE');
  });
});

describe('round 4: legacy behaviour and addresses', () => {
  test('D: a legacy single-folder site stays byte-identical after `sync` (no database identity, no provenance)', async () => {
    const { ws, store, publisher } = await setup();
    const site = { ...makeSite({ dir: ws, sources: [local('content', ['/'], './content')], registry, id: 'local' }), dbPath: dbIn(ws) };
    const synced = await syncSource(site, 'content', { registry, publishedPages: storePagesReader(store, 'local') });
    assert.ok(synced.accepted, synced.message);
    assert.equal((await publisher.publish({ pages: ['help'], requestedBy: 'test' })).state, 'committed');
    publisher.close();
    assert.deepEqual(store.keys().filter(isProvenanceKey), []);
    const db = new DatabaseSync(dbIn(ws));
    const instance = db.prepare("SELECT name FROM sqlite_master WHERE name = 'source_meta'").get() ? db.prepare("SELECT value FROM source_meta WHERE key = 'db_instance'").get() : undefined;
    db.close();
    assert.equal(instance, undefined);
  });

  test('metadata addresses: embedded 169.254 forms (6to4, Teredo, local-use NAT64) and other clouds’ endpoints are always refused', async () => {
    const { isAlwaysBlocked, isPublicAddress } = await import('../../dist/sources/approved-fetch.js');
    const teredo = (v4) => {
      const n = v4.split('.').map(Number);
      const hi = ((n[0] << 8) | n[1]) ^ 0xffff;
      const lo = ((n[2] << 8) | n[3]) ^ 0xffff;
      return `2001:0:4136:e378:8000:63bf:${hi.toString(16)}:${lo.toString(16)}`;
    };
    for (const a of ['2002:a9fe:a9fe::1', teredo('169.254.169.254'), '64:ff9b:1::a9fe:a9fe', '168.63.129.16', '100.100.100.200', '192.0.0.192', '::ffff:168.63.129.16']) {
      assert.equal(isAlwaysBlocked(a), true, a);
      assert.equal(isPublicAddress(a), false, a);
    }
    assert.equal(isAlwaysBlocked('8.8.8.8'), false);
    assert.equal(isAlwaysBlocked(teredo('8.8.8.8')), false);
  });
});
