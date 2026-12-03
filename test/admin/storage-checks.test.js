// Storage diagnostics against local SeaweedFS (127.0.0.1:8333) only,
// through a REAL `foliwake admin` process. Uses `foliwake-test-*` buckets that
// the TEST creates and deletes (the admin server never creates a bucket).
//
// - storage-access is read-only: the bucket listing is identical before/after.
// - storage-write writes only under `_probe/admin-<random>/` and deletes
//   exactly those keys: the listing is identical before/after; refs, releases
//   and content are never touched.
// - A missing bucket is reported, never created.
//
// Unreachable SeaweedFS fails the suite (like test/store); FOLIWAKE_SKIP_STORE=1 skips it.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';

import { AwsClient } from 'aws4fetch';

import { createS3Store } from '../../dist/store/index.js';
import { createTestBucket, deleteTestBucket, randomBucketName, s3Environment } from '../store/helpers.js';
import { folderSite, signIn, startAdmin, tempProject, waitFor, writeConfig } from './helpers.js';

const env = await s3Environment();
const SENTINEL = 'SENTINEL-ADMIN-SECRET-5e71';

async function listKeys(config, bucket) {
  const client = new AwsClient({ accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, service: 's3', region: config.region, retries: 0 });
  const url = new URL(`${config.endpoint.replace(/\/+$/, '')}/${bucket}`);
  url.searchParams.set('list-type', '2');
  const res = await fetch(await client.sign(url.toString(), { method: 'GET' }));
  const xml = await res.text();
  if (res.status === 404) return null; // no such bucket
  assert.equal(res.status, 200, xml.slice(0, 200));
  return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]).sort();
}

describe('foliwake admin: storage checks (SeaweedFS)', { skip: env.skip }, () => {
  let unbound;
  let bound;
  let foreign;
  let missingBucket;
  let project;
  let admin;
  let client;
  let revision;

  before(async () => {
    if (env.unreachable) throw new Error(env.unreachable);
    unbound = await createTestBucket(env);
    bound = await createTestBucket(env);
    foreign = await createTestBucket(env);
    missingBucket = randomBucketName();
    // `bound`: published-looking content the probe must never touch.
    const store = bound.makeStore();
    await store.putCreateOnly('site.json', Buffer.from(JSON.stringify({ schema: 'site-binding/1', site: 'bound', storage_target: `http://127.0.0.1:8333/${bound.bucket}`, created_at: '2026-10-19T00:00:00Z', adopted: false })), 'application/json');
    await store.putCreateOnly('refs/live.json', Buffer.from('{"schema":"site-ref/1"}'), 'application/json');
    await store.putCreateOnly('site-releases/sr_x.json', Buffer.from('{}'), 'application/json');
    await store.putCreateOnly('blobs/sha256/abc', Buffer.from('content'));
    // `foreign`: bound to another site.
    await foreign.makeStore().putCreateOnly('site.json', Buffer.from(JSON.stringify({ schema: 'site-binding/1', site: 'someone-else', storage_target: 'x', created_at: '2026-10-19T00:00:00Z', adopted: false })), 'application/json');

    project = await tempProject(['unbound', 'bound', 'foreign', 'missing', 'nocreds', 'badcreds']);
    const endpoint = env.config.endpoint;
    await writeConfig(project.file, {
      version: 1,
      sites: [
        folderSite('unbound', { endpoint, bucket: unbound.bucket }),
        folderSite('bound', { endpoint, bucket: bound.bucket }),
        folderSite('foreign', { endpoint, bucket: foreign.bucket }),
        folderSite('missing', { endpoint, bucket: missingBucket }),
        { ...folderSite('nocreds'), storage: { endpoint, bucket: `${unbound.bucket}-n`, accessKeyEnv: 'ADMIN_TEST_UNSET_KEY', secretKeyEnv: 'ADMIN_TEST_UNSET_SECRET' } },
        { ...folderSite('badcreds'), storage: { endpoint, bucket: unbound.bucket.replace(/.$/, 'z'), accessKeyEnv: 'ADMIN_TEST_BAD_KEY', secretKeyEnv: 'ADMIN_TEST_BAD_SECRET' } },
      ],
    });
    admin = await startAdmin(project.file, { env: { ADMIN_TEST_BAD_KEY: SENTINEL, ADMIN_TEST_BAD_SECRET: SENTINEL } });
    client = await signIn(admin);
    revision = (await client.get('/api/project')).json.revision;
  });

  after(async () => {
    await admin?.stop();
    for (const b of [unbound, bound, foreign]) await b?.cleanup();
    if (missingBucket) await deleteTestBucket({ ...env.config, bucket: missingBucket });
    if (project) await rm(project.dir, { recursive: true, force: true });
  });

  test('storage-access is read-only: reachable + binding reported, labelled with the revision; nothing written', async () => {
    const before = await listKeys(unbound.config, unbound.bucket);
    const res = await client.post('/api/sites/unbound/checks/storage-access');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.revision, revision);
    assert.equal(res.json.target, `http://127.0.0.1:8333/${unbound.bucket}`);
    assert.ok(res.json.checkedAt);
    const items = Object.fromEntries(res.json.items.map((i) => [i.name, i]));
    assert.equal(items.Credentials.ok, true);
    assert.equal(items.Reachable.ok, true);
    assert.equal(items.Binding.ok, false, 'unbound bucket');
    assert.match(items.Binding.message, /SITE_NOT_ADOPTED/);
    assert.equal(res.json.ok, false);
    assert.deepEqual(await listKeys(unbound.config, unbound.bucket), before);
  });

  test('storage-access on a missing bucket reports it and never creates it', async () => {
    const res = await client.post('/api/sites/missing/checks/storage-access');
    assert.equal(res.json.ok, false);
    assert.match(res.json.items.find((i) => i.name === 'Reachable').message, /does not exist/);
    assert.equal(await listKeys(env.config, missingBucket), null, 'bucket still absent');
    const write = await client.post('/api/sites/missing/checks/storage-write');
    assert.equal(write.json.ok, false);
    assert.equal(write.json.cleanup, 'not-needed');
    assert.equal(await listKeys(env.config, missingBucket), null, 'bucket still absent after the write probe');
    const status = await client.get('/api/sites/missing/status');
    assert.deepEqual(status.json.available, false);
    assert.match(status.json.reason, /does not exist yet/);
  });

  test('storage-write probes C1–C5 under _probe/admin-<random>/ and deletes exactly those keys; refs, releases and content untouched', async () => {
    const before = await listKeys(bound.config, bound.bucket);
    const store = bound.makeStore();
    const liveBefore = await store.get('refs/live.json');
    const res = await client.post('/api/sites/bound/checks/storage-write');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, true, JSON.stringify(res.json));
    assert.equal(res.json.cleanup, 'complete');
    assert.match(res.json.prefix, /^_probe\/admin-[0-9a-f]{16}\/$/);
    assert.equal(res.json.revision, revision);
    assert.equal(res.json.leftoverKeys, undefined);
    assert.deepEqual(await listKeys(bound.config, bound.bucket), before, 'bucket listing identical: probe objects removed, nothing else changed');
    assert.equal((await store.get('refs/live.json')).token, liveBefore.token, 'refs/live.json untouched');
    // Status reads fixed keys only.
    const status = await client.get('/api/sites/bound/status');
    assert.equal(status.json.available, true);
  });

  test('identical concurrent write checks are coalesced into one probe', async () => {
    const [a, b] = await Promise.all([client.post('/api/sites/unbound/checks/storage-write'), client.post('/api/sites/unbound/checks/storage-write')]);
    assert.equal(a.json.prefix, b.json.prefix);
    assert.equal(a.json.cleanup, 'complete');
    assert.deepEqual(await listKeys(unbound.config, unbound.bucket), []);
  });

  test('a bucket bound to another site is not written; missing credential variables are reported by name without contacting the store', async () => {
    const before = await listKeys(foreign.config, foreign.bucket);
    const res = await client.post('/api/sites/foreign/checks/storage-write');
    assert.equal(res.json.ok, false);
    assert.equal(res.json.cleanup, 'not-needed');
    assert.match(res.json.items.find((i) => i.name === 'Binding').message, /bound to site "someone-else"/);
    assert.deepEqual(await listKeys(foreign.config, foreign.bucket), before);
    const access = await client.post('/api/sites/foreign/checks/storage-access');
    assert.equal(access.json.items.find((i) => i.name === 'Binding').ok, false);

    const nocreds = await client.post('/api/sites/nocreds/checks/storage-access');
    assert.equal(nocreds.json.ok, false);
    assert.equal(nocreds.json.items.length, 1);
    assert.match(nocreds.json.items[0].message, /ADMIN_TEST_UNSET_KEY, ADMIN_TEST_UNSET_SECRET not set/);
    const nocredsWrite = await client.post('/api/sites/nocreds/checks/storage-write');
    assert.equal(nocredsWrite.json.cleanup, 'not-needed');
    const status = await client.get('/api/sites/nocreds/status');
    assert.equal(status.json.available, false);
  });

  test('wrong credential values fail the check without ever appearing in a response', async () => {
    const access = await client.post('/api/sites/badcreds/checks/storage-access');
    assert.equal(access.json.ok, false);
    const write = await client.post('/api/sites/badcreds/checks/storage-write');
    assert.equal(write.json.ok, false);
    const view = await client.get('/api/sites/badcreds');
    for (const res of [access, write, view, await client.get('/api/sites/badcreds/status'), await client.get('/api/project')]) {
      assert.ok(!res.text.includes(SENTINEL), 'credential value never returned');
    }
    assert.ok(!admin.stdout.includes(SENTINEL) && !admin.stderr.includes(SENTINEL), 'nor logged');
  });

  test('the probe-object delete refuses any key outside _probe/', async () => {
    const { deleteProbeObject } = await import('../../dist/store/s3.js');
    const store = createS3Store(bound.config);
    for (const key of ['refs/live.json', 'site.json', '_probe', '_probex/a', '_probe/../refs/live.json']) {
      await assert.rejects(deleteProbeObject(store, key), TypeError, key);
    }
    assert.equal((await store.get('refs/live.json')).status, 'ok');
  });
});

// A proxy in front of SeaweedFS that can hold chosen requests forever (until
// the client gives up), to prove that a timed-out probe is really stopped and
// that its cleanup is bounded.
async function holdingProxy(target) {
  const http = await import('node:http');
  const state = { hold: () => false, held: 0, aborted: 0, after: [], recording: false };
  const server = http.createServer((req, res) => {
    if (state.recording) state.after.push(`${req.method} ${req.url}`);
    if (state.hold(req)) {
      state.held += 1;
      req.resume();
      res.on('close', () => (state.aborted += 1)); // the client closed the connection
      return;
    }
    const upstream = http.request(`${target}${req.url}`, { method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, endpoint: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

describe('foliwake admin: a timed-out write probe is stopped and its cleanup is bounded (SeaweedFS)', { skip: env.skip }, () => {
  let bucket;
  let proxy;
  let project;
  let admin;
  let client;

  before(async () => {
    if (env.unreachable) throw new Error(env.unreachable);
    bucket = await createTestBucket(env);
    proxy = await holdingProxy(env.config.endpoint.replace(/\/+$/, ''));
    project = await tempProject(['slow']);
    await writeConfig(project.file, { version: 1, sites: [folderSite('slow', { endpoint: proxy.endpoint, bucket: bucket.bucket })] });
    admin = await startAdmin(project.file, { env: { FOLIWAKE_ADMIN_CHECK_TIMEOUT_MS: '1500' } });
    client = await signIn(admin);
  });

  after(async () => {
    await admin?.stop();
    await proxy?.close();
    await bucket?.cleanup();
    if (project) await rm(project.dir, { recursive: true, force: true });
  });

  test('timeout aborts the in-flight probe requests; nothing more is sent; cleanup deletes the probe keys', async () => {
    proxy.state.hold = (req) => req.method === 'PUT' && req.url.includes('/concurrent-create');
    const started = Date.now();
    const res = await client.post('/api/sites/slow/checks/storage-write');
    const took = Date.now() - started;
    assert.equal(res.json.ok, false);
    assert.match(res.json.message, /did not finish within 1500 ms and was stopped/);
    assert.match(res.json.items.find((i) => i.name === 'Capabilities').message, /in-flight requests were aborted/);
    assert.equal(res.json.cleanup, 'complete', JSON.stringify(res.json));
    assert.ok(took < 1500 + 5000 + 2000, `bounded: ${took} ms`);
    assert.equal(proxy.state.held, 5, 'five concurrent create-only PUTs were in flight');
    await waitFor(() => proxy.state.aborted >= 5, 'every held request was aborted by the client');
    assert.equal(proxy.state.aborted, 5, 'every held request was aborted by the client');
    proxy.state.recording = true;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(proxy.state.after, [], 'the stopped probe sends nothing afterwards');
    proxy.state.recording = false;
    assert.deepEqual(await listKeys(bucket.config, bucket.bucket), []);
  });

  test('a status read that hangs is aborted at the deadline (no background reads)', async () => {
    proxy.state.hold = (req) => req.method === 'GET' && req.url.includes('refs/live.json');
    proxy.state.held = 0;
    proxy.state.aborted = 0;
    const started = Date.now();
    const res = await client.get('/api/sites/slow/status');
    assert.ok(Date.now() - started < 1500 + 1500, `bounded: ${Date.now() - started} ms`);
    assert.equal(res.json.available, false);
    assert.match(res.json.reason, /reads were stopped/);
    await waitFor(() => proxy.state.aborted >= proxy.state.held, 'the held read was aborted by the server');
    assert.equal(proxy.state.aborted, proxy.state.held, 'the held read was aborted by the server');
    proxy.state.recording = true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.deepEqual(proxy.state.after, [], 'nothing is read afterwards');
    proxy.state.recording = false;
    proxy.state.hold = () => false;
  });

  test('a cleanup that cannot finish is bounded and reports exactly the probe keys left behind', async () => {
    proxy.state.hold = (req) => req.method === 'DELETE' || (req.method === 'PUT' && req.url.includes('/concurrent-create'));
    proxy.state.held = 0;
    const started = Date.now();
    const res = await client.post('/api/sites/slow/checks/storage-write');
    const took = Date.now() - started;
    assert.equal(res.json.cleanup, 'incomplete');
    assert.ok(took < 1500 + 5000 + 2000, `bounded: ${took} ms`);
    assert.ok(res.json.leftoverKeys.length >= 1);
    for (const key of res.json.leftoverKeys) assert.ok(key.startsWith(res.json.prefix), key);
    const keys = await listKeys(bucket.config, bucket.bucket);
    assert.ok(keys.length > 0 && keys.every((k) => k.startsWith(res.json.prefix) && res.json.leftoverKeys.includes(k)), `only reported probe keys remain: ${keys}`);
    // The test removes what the server reported.
    proxy.state.hold = () => false;
    const { deleteProbeObject } = await import('../../dist/store/s3.js');
    for (const key of res.json.leftoverKeys) await deleteProbeObject(bucket.makeStore(), key);
    assert.deepEqual(await listKeys(bucket.config, bucket.bucket), []);
  });
});
