// Owner decisions of 2026-11-10 for #119: (5) the sites are in the server's one
// database with accounts and organisations, `sites.org` a real foreign key;
// (7) a writer nudges the local services right away, a slow safety check remains.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { loadProjectConfig } from '../../dist/sites/config.js';
import { writeSites } from '../../dist/sites/site-writes.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { closeSiteStores, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { LISTENER_STALE_MS } from '../../dist/sites/notify.js';
import { watchStoredSites } from '../../dist/sites/watch.js';
import { hostedServer, plainSite } from './sites-database-helpers.js';

after(() => closeSiteStores());

test('one file: accounts and sites together; a site needs its organisation, which cannot go while it has sites', async () => {
  const { file, env } = await hostedServer();
  const database = serverDatabaseFile(file);
  assert.match(database, /\.foliwake\.config\.json\.auth\/accounts\.sqlite$/);
  const db = new DatabaseSync(database);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  for (const table of ['accounts', 'organizations', 'memberships', 'invitations', 'audit', 'sites', 'site_revisions', 'site_listeners', 'site_store']) assert.ok(tables.includes(table), table);
  db.exec('PRAGMA foreign_keys = ON');
  assert.throws(() => db.prepare("DELETE FROM organizations WHERE id = 'gadget'").run(), /FOREIGN KEY/);
  db.close();
  const store = new SqliteSiteStore(database);
  await assert.rejects(writeSites({ configFile: file, store, writes: [{ id: 'orphan', entry: plainSite('orphan', { org: 'nobody' }), expect: { absent: true } }], actor: 't', action: 'create', env }), { code: 'SITE_ORG_UNKNOWN' });
  assert.equal(await store.revision(), 1, 'nothing written');
  store.close();
});

test('a write nudges a following service at once (the safety check is ten minutes away)', async () => {
  const { file, env } = await hostedServer();
  const project = await loadProjectConfig({ file, env: {} });
  const changes = [];
  const stop = await watchStoredSites({ project, onChange: (next) => changes.push(next), onError: (error) => changes.push(error), intervalMs: 600_000 });
  const other = new SqliteSiteStore(serverDatabaseFile(file));
  const started = Date.now();
  await writeSites({ configFile: file, store: other, writes: [{ id: 'fresh', entry: plainSite('fresh'), expect: { absent: true } }], actor: 't', action: 'create', env });
  while (changes.length === 0 && Date.now() - started < 5000) await new Promise((resolve) => setTimeout(resolve, 10));
  stop();
  other.close();
  assert.equal(changes.length, 1, 'nudged');
  assert.ok(changes[0].sites.has('fresh'));
  assert.ok(Date.now() - started < 5000);
});

test('a registration not refreshed is forgotten', async () => {
  const { file } = await hostedServer();
  let now = 1_000_000;
  const store = new SqliteSiteStore(serverDatabaseFile(file), () => now);
  await store.listen(40001, 123);
  now += LISTENER_STALE_MS + 1;
  await store.listen(40002, 124);
  assert.deepEqual(await store.listeners(now - LISTENER_STALE_MS), [{ port: 40002, pid: 124 }]);
  store.close();
});

test('accounts first: a populated accounts.sqlite keeps its data when the site store opens it', async () => {
  const { mkdtemp, realpath, writeFile } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { AccountStore } = await import('../../dist/accounts/store.js');
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-accounts-first-')));
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, `${JSON.stringify({ version: 1, addresses: { liveDomain: 'live.localhost', previewDomain: 'preview.localhost', scheme: 'http' }, siteStore: { kind: 'sqlite' } })}\n`);
  const database = serverDatabaseFile(file);
  const accounts = new AccountStore(database);
  accounts.ensureOrganization('default', 'Default');
  accounts.ensureOrganization('acme', 'Acme');
  const db = new DatabaseSync(database);
  db.prepare("INSERT INTO accounts (id, email, created_at) VALUES ('acc_1', 'owner@example.test', 1)").run();
  db.prepare("INSERT INTO memberships (org, account_id, role, created_at) VALUES ('acme', 'acc_1', 'admin', 1)").run();
  db.close();
  accounts.close();
  const store = new SqliteSiteStore(database);
  await writeSites({ configFile: file, store, writes: [{ id: 'shop', entry: plainSite('shop', { org: 'acme' }), expect: { absent: true } }], actor: 't', action: 'create', env: {} });
  const check = new DatabaseSync(database);
  assert.deepEqual(check.prepare('SELECT id FROM organizations ORDER BY id').all().map((row) => row.id), ['acme', 'default']);
  assert.deepEqual(check.prepare('SELECT org, account_id, role FROM memberships').all().map((row) => ({ ...row })), [{ org: 'acme', account_id: 'acc_1', role: 'admin' }]);
  assert.equal(check.prepare("SELECT email FROM accounts WHERE id = 'acc_1'").get().email, 'owner@example.test');
  assert.deepEqual(check.prepare('SELECT id, org FROM sites').all().map((row) => ({ ...row })), [{ id: 'shop', org: 'acme' }]);
  check.close();
  store.close();
  // And the other way round: a store that opened first leaves a file accounts can use.
  const again = new AccountStore(database);
  again.ensureOrganization('later', 'Later');
  again.close();
});
