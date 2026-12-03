// The local nudge channel. Anyone on the machine can
// send datagrams to a registered port; a flood costs at most one check per gap,
// a payload is never read, and the last real change is still picked up.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { after, test } from 'node:test';

import { loadProjectConfig } from '../../dist/sites/config.js';
import { writeSites } from '../../dist/sites/site-writes.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { closeSiteStores, openSiteStore, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { watchStoredSites } from '../../dist/sites/watch.js';
import { hostedServer, plainSite } from './sites-database-helpers.js';

after(() => closeSiteStores());

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function follower(minGapMs, { slowMs = 0 } = {}) {
  const server = await hostedServer();
  const project = await loadProjectConfig({ file: server.file, env: {} });
  const store = openSiteStore(project.siteStore);
  let checks = 0;
  const revision = store.revision.bind(store);
  store.revision = async () => {
    checks += 1;
    if (slowMs) await wait(slowMs);
    return revision();
  };
  const changes = [];
  const errors = [];
  const stop = await watchStoredSites({ project, onChange: (next) => changes.push(next), onError: (error) => errors.push(error), intervalMs: 600_000, minGapMs });
  const [{ port }] = await store.listeners(0);
  return { ...server, store, stop, port, changes, errors, checks: () => checks };
}

async function send(port, payloads) {
  const socket = dgram.createSocket('udp4');
  for (const payload of payloads) await new Promise((resolve) => socket.send(payload, port, '127.0.0.1', resolve));
  socket.close();
}

test('a flood of datagrams: at most one check per gap, and a real change after it still lands', async () => {
  const f = await follower(300);
  const started = Date.now();
  await send(f.port, Array.from({ length: 500 }, () => Buffer.alloc(0)));
  await wait(700);
  const elapsed = Date.now() - started;
  assert.ok(f.checks() <= Math.ceil(elapsed / 300) + 1, `${f.checks()} checks in ${elapsed} ms`);
  assert.deepEqual(f.changes, []);
  const other = new SqliteSiteStore(serverDatabaseFile(f.file));
  await writeSites({ configFile: f.file, store: other, writes: [{ id: 'fresh', entry: plainSite('fresh'), expect: { absent: true } }], actor: 't', action: 'create', env: f.env });
  await send(f.port, Array.from({ length: 200 }, () => Buffer.alloc(0)));
  const end = Date.now() + 3000;
  while (f.changes.length === 0 && Date.now() < end) await wait(20);
  f.stop();
  other.close();
  assert.equal(f.changes.length, 1);
  assert.ok(f.changes[0].sites.has('fresh'));
  assert.deepEqual(f.errors, []);
});

test('a payload is never read: spoofed datagrams change nothing and break nothing', async () => {
  const f = await follower(50);
  await send(f.port, [Buffer.from('sites-changed'), Buffer.from('{"sites":[{"id":"evil"}]}'), Buffer.from('DROP TABLE sites;'), Buffer.alloc(60_000, 0xff)]);
  await wait(300);
  assert.deepEqual(f.changes, [], 'nothing changed, so nothing is reloaded');
  assert.deepEqual(f.errors, []);
  assert.deepEqual([...(await loadProjectConfig({ file: f.file, env: {} })).sites.keys()], ['ultra', 'gadget']);
  f.stop();
});

test('the writer sends an empty datagram', async () => {
  const { file, env } = await hostedServer();
  const store = new SqliteSiteStore(serverDatabaseFile(file));
  const socket = dgram.createSocket('udp4');
  const received = new Promise((resolve) => socket.on('message', (message) => resolve(message)));
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  await store.listen(socket.address().port, process.pid);
  await writeSites({ configFile: file, store, writes: [{ id: 'fresh', entry: plainSite('fresh'), expect: { absent: true } }], actor: 't', action: 'create', env });
  assert.equal((await received).length, 0);
  socket.close();
  store.close();
});

test('a change written during the throttled window lands through the trailing check', async () => {
  const f = await follower(1000);
  const started = Date.now();
  await send(f.port, [Buffer.alloc(0)]); // check 1: nothing changed yet; the next second is throttled
  while (f.checks() === 0 && Date.now() - started < 2000) await wait(5);
  const other = new SqliteSiteStore(serverDatabaseFile(f.file));
  // Within the window: the writer's own nudge is held back, not dropped.
  await writeSites({ configFile: f.file, store: other, writes: [{ id: 'fresh', entry: plainSite('fresh'), expect: { absent: true } }], actor: 't', action: 'create', env: f.env });
  assert.ok(Date.now() - started < 1000, 'written inside the throttled window');
  assert.deepEqual(f.changes, []);
  while (f.changes.length === 0 && Date.now() - started < 4000) await wait(20);
  f.stop();
  other.close();
  assert.equal(f.changes.length, 1);
  assert.ok(f.changes[0].sites.has('fresh'));
  assert.equal(f.checks(), 2, 'one throttled check, then the trailing one');
});

test('stop() during a running check: no report and no later check (a pending trailing check is dropped)', async () => {
  const f = await follower(50, { slowMs: 300 });
  await send(f.port, [Buffer.alloc(0)]);
  while (f.checks() === 0) await wait(5); // check 1 is running (slow)
  const other = new SqliteSiteStore(serverDatabaseFile(f.file));
  await writeSites({ configFile: f.file, store: other, writes: [{ id: 'fresh', entry: plainSite('fresh'), expect: { absent: true } }], actor: 't', action: 'create', env: f.env });
  await send(f.port, [Buffer.alloc(0), Buffer.alloc(0)]); // a check would follow: `again`
  f.stop();
  await wait(1000);
  other.close();
  assert.equal(f.checks(), 1, 'nothing ran after stop()');
  assert.deepEqual(f.changes, [], 'the running check reported nothing');
  assert.deepEqual(f.errors, []);
});
