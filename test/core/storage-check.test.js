// `sites.storageSummary`, `sites.checkStorage` and `sites.checkStorageTarget` (src/core/sites/storage/): who
// may, and on real storage (a local folder and the local SeaweedFS, two sites in a site database): the
// summary, "Check now", and the target check step by step: a pass, a key that may not delete, a variable
// that is not set (no request sent), a bucket that is not empty or holds another site, this site's own
// earlier copy, refusals. No answer holds a key value.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { moveSitesIntoStore } from '../sites/sites-database-helpers.js';
import { asRole, coreErrorOf, fakeRuntime, memberOf } from './helpers.js';

describe('who may check storage', () => {
  const { runtime } = fakeRuntime({ org: 'acme' });
  const target = { kind: 'local' };
  const calls = {
    checkStorage: (grant) => createCaller(runtime, { grant }).sites.checkStorage({ site: 'acme' }),
    checkStorageTarget: (grant) => createCaller(runtime, { grant }).sites.checkStorageTarget({ site: 'acme', target }),
  };
  for (const [name, call] of Object.entries(calls)) {
    const title =
      `${name}: another organisation FORBIDDEN, no grant UNAUTHORIZED, a developer ROLE_FORBIDS, ` +
      'an organisation admin INSTALLATION_REQUIRED';
    test(title, async () => {
      assert.equal((await coreErrorOf(call(memberOf('other-org')))).coreError.code, 'FORBIDDEN');
      assert.equal((await coreErrorOf(call(null))).coreError.code, 'UNAUTHORIZED');
      assert.equal((await coreErrorOf(call(asRole('acme', 'developer')))).coreError.code, 'ROLE_FORBIDS');
      assert.equal((await coreErrorOf(call(asRole('acme', 'admin')))).coreError.code, 'INSTALLATION_REQUIRED');
    });
  }
  test('storageSummary: another organisation FORBIDDEN, no grant UNAUTHORIZED, a developer ROLE_FORBIDS', async () => {
    const summary = (grant) => createCaller(runtime, { grant }).sites.storageSummary({ site: 'acme' });
    assert.equal((await coreErrorOf(summary(memberOf('other-org')))).coreError.code, 'FORBIDDEN');
    assert.equal((await coreErrorOf(summary(null))).coreError.code, 'UNAUTHORIZED');
    assert.equal((await coreErrorOf(summary(asRole('acme', 'developer')))).coreError.code, 'ROLE_FORBIDS');
  });
});

// ---------------------------------------------------------------- real storage

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(
  () => true,
  () => false,
);
const skip =
  process.env.FOLIWAKE_SKIP_STORE === '1' || process.env.FOLIWAKE_S3_ENDPOINT || !reachable
    ? 'local SeaweedFS not reachable, FOLIWAKE_SKIP_STORE=1, or FOLIWAKE_S3_ENDPOINT set'
    : false;

const seaweed = localStoreConfig();
/** Key variables the targets name; their values are the local SeaweedFS test keys. */
const KEY_ID_ENV = 'E1_CHECK_KEY_ID';
const SECRET_ENV = 'E1_CHECK_SECRET';
const SECRET_VALUES = [seaweed.accessKeyId, seaweed.secretAccessKey];
const newBucket = () => `foliwake-test-e1-${randomBytes(5).toString('hex')}`;
const buckets = [];

/** A fresh SeaweedFS bucket (deleted after the tests). */
async function freshBucket() {
  const bucket = newBucket();
  buckets.push(bucket);
  await ensureBucket(openStore({ ...seaweed, bucket }), { create: true });
  return { bucket, store: openStore({ ...seaweed, bucket }), admin: bucketAdmin({ ...seaweed, bucket }) };
}

const otherTarget = (bucket, endpoint = seaweed.endpoint) => ({
  kind: 'other',
  endpoint,
  region: 'us-east-1',
  bucket,
  keyIdEnv: KEY_ID_ENV,
  secretEnv: SECRET_ENV,
});

const stepOf = (answer, id) => answer.steps.find((step) => step.id === id);

/** Every answer the tests saw, for the check that none holds a key value. */
const answers = [];
const logs = [];

/** A local SeaweedFS stand-in that forwards everything but answers each DELETE 403 AccessDenied. */
async function denyingDeletes() {
  const server = http.createServer((req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(403, { 'content-type': 'application/xml' });
      res.end('<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>');
      return;
    }
    const upstream = http.request({
      host: '127.0.0.1',
      port: 8333,
      method: req.method,
      path: req.url,
      headers: req.headers,
    });
    upstream.on('response', (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    req.pipe(upstream);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

describe('storage summary and checks on real storage (a local folder, SeaweedFS)', { skip }, () => {
  let project;
  let local;
  let s3Bucket;
  let runtime;
  let owner;
  before(async () => {
    process.env[KEY_ID_ENV] = seaweed.accessKeyId;
    process.env[SECRET_ENV] = seaweed.secretAccessKey;
    project = await makeProject({ ids: ['a', 'b'], endpoint: pathToFileURL(path.join(os.tmpdir(), 'unused')).href });
    local = pathToFileURL(path.join(project.root, 'storage')).href;
    s3Bucket = newBucket();
    buckets.push(s3Bucket);
    const raw = JSON.parse(await readFile(project.file, 'utf8'));
    raw.sites[0].storage = { endpoint: local, bucket: 'site-a' };
    raw.sites[1].storage = { endpoint: seaweed.endpoint, bucket: s3Bucket };
    await writeFile(project.file, JSON.stringify(raw, null, 2));
    await moveSitesIntoStore(project.file, process.env);
    await seedSiteA(local);
    await ensureBucket(openStore({ ...seaweed, bucket: s3Bucket }), { create: true });
    const cli = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
    runtime = { ...cli, logDetail: (line) => logs.push(line) };
    owner = createOperatorCaller(runtime);
  });
  after(async () => {
    await closeCore(runtime);
    closeLocalStores();
    closeSiteStores();
    for (const bucket of buckets) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    delete process.env[KEY_ID_ENV];
    delete process.env[SECRET_ENV];
    await project?.cleanup();
  });

  const call = async (promise) => {
    const answer = await promise;
    answers.push(answer);
    return answer;
  };

  test('the owner sees where a local site is kept, its size counted now, and that it can move', async () => {
    const summary = await call(owner.sites.storageSummary({ site: 'a' }));
    assert.equal(summary.kind, 'local');
    assert.equal(summary.details, 'shown');
    assert.equal(summary.folder, path.join(project.root, 'storage', 'site-a'));
    assert.equal(summary.keys, null);
    assert.deepEqual([summary.usage.objects, summary.usage.bytes], [2, 11]);
    assert.ok(summary.freeBytes > 0);
    assert.equal(summary.canMove, true);
    assert.equal(summary.previous, null);
  });

  test('an organisation admin sees the kind, usage and last check only', async () => {
    const admin = createCaller(runtime, { grant: asRole('default', 'admin') });
    const summary = await call(admin.sites.storageSummary({ site: 'a' }));
    assert.equal(summary.details, 'hidden');
    for (const key of ['folder', 'bucket', 'endpoint', 'freeBytes', 'keyIdEnv'])
      assert.equal(key in summary, false, key);
    assert.equal(summary.canMove, false);
    assert.equal(summary.moveUnavailable.code, 'INSTALLATION_REQUIRED');
  });

  test('Check now of S3 storage: every step passes, its test files are gone, the count is kept', async () => {
    const before = await call(owner.sites.storageSummary({ site: 'b' }));
    assert.equal(before.kind, 'other');
    assert.equal(before.usage, null, 'S3 usage is not counted before a check');
    assert.deepEqual(before.keys, { keyId: 'set', secret: 'set' });
    await openStore({ ...seaweed, bucket: s3Bucket }).putCreateOnly('media/x', Buffer.from('12345'));
    const check = await call(owner.sites.checkStorage({ site: 'b' }));
    assert.equal(check.ok, true, JSON.stringify(check.steps));
    assert.deepEqual(
      check.steps.map((step) => [step.id, step.ok]),
      [
        ['env', true],
        ['reach', true],
        ['list', true],
        ['write', true],
        ['read', true],
        ['conditional', true],
        ['delete', true],
      ],
    );
    assert.deepEqual([check.usage.objects, check.usage.bytes], [1, 5]);
    assert.equal((await bucketAdmin({ ...seaweed, bucket: s3Bucket }).count('_probe/')).objects, 0);
    const after = await call(owner.sites.storageSummary({ site: 'b' }));
    assert.equal(after.usage.objects, 1);
    assert.deepEqual([after.lastCheck.read, after.lastCheck.write, after.lastCheck.by], [true, true, 'manual']);
  });

  test('Check now of a local folder passes and leaves no test file', async () => {
    const check = await call(owner.sites.checkStorage({ site: 'a' }));
    assert.equal(check.ok, true, JSON.stringify(check.steps));
    assert.equal(check.usage.objects, 2);
    const left = await bucketAdmin({ ...seaweed, endpoint: local, bucket: 'site-a' }).count('_probe/');
    assert.equal(left.objects, 0);
  });

  test('a target check passes on an empty bucket: endpoint as resolved, key variable by name', async () => {
    const { bucket, admin } = await freshBucket();
    const check = await call(owner.sites.checkStorageTarget({ site: 'a', target: otherTarget(bucket) }));
    assert.equal(check.ok, true, JSON.stringify(check.steps));
    const ids = ['env', 'reach', 'list', 'empty', 'write', 'read', 'conditional', 'delete'];
    assert.deepEqual(
      check.steps.map((step) => [step.id, step.ok]),
      ids.map((id) => [id, true]),
    );
    assert.equal(check.endpoint, seaweed.endpoint);
    assert.equal(check.checkedWith, KEY_ID_ENV);
    assert.equal(check.ownCopy, false);
    assert.equal((await admin.count()).objects, 0, 'the test files are deleted');
  });

  test('a key that may not delete: the delete step fails with its code, the test files are named', async () => {
    const { bucket, admin } = await freshBucket();
    const proxy = await denyingDeletes();
    try {
      const check = await call(
        owner.sites.checkStorageTarget({ site: 'a', target: otherTarget(bucket, proxy.endpoint) }),
      );
      assert.equal(check.ok, false);
      const removal = stepOf(check, 'delete');
      assert.equal(removal.ok, false);
      assert.deepEqual(removal.provider, { status: 403, code: 'AccessDenied' });
      assert.ok(check.leftover.length > 0 && check.leftover.every((key) => key.startsWith('_probe/move-')));
      assert.ok(check.steps.filter((step) => step.id !== 'delete').every((step) => step.ok === true));
    } finally {
      proxy.close();
      await admin.remove((await allKeys(admin)).filter((key) => key.startsWith('_probe/')));
    }
  });

  test('a key variable that is not set stops the check before any request', async () => {
    const { bucket } = await freshBucket();
    const target = { ...otherTarget(bucket), secretEnv: 'E1_CHECK_NOT_SET' };
    const sent = countRequests();
    try {
      const check = await call(owner.sites.checkStorageTarget({ site: 'a', target }));
      assert.equal(check.ok, false);
      assert.deepEqual(stepOf(check, 'env'), {
        id: 'env',
        ok: false,
        message: stepOf(check, 'env').message,
        code: 'STORAGE_KEYS_MISSING',
        variable: 'secretEnv',
      });
      assert.ok(check.steps.slice(1).every((step) => step.ok === null));
      assert.equal(sent.count(), 0, 'no request reached the storage');
    } finally {
      sent.restore();
    }
  });

  test('a bucket that holds files is refused at "empty"; nothing is written', async () => {
    const { bucket, store, admin } = await freshBucket();
    await store.putCreateOnly('pages/old.html', Buffer.from('old'));
    const check = await call(owner.sites.checkStorageTarget({ site: 'a', target: otherTarget(bucket) }));
    assert.equal(stepOf(check, 'empty').ok, false);
    assert.equal(stepOf(check, 'empty').code, 'STORAGE_TARGET_NOT_EMPTY');
    assert.equal(stepOf(check, 'write').ok, null);
    assert.deepEqual(await allKeys(admin), ['pages/old.html']);
  });

  test("a bucket bound to another site is refused; so is this site's own copy while no move is recorded", async () => {
    const foreign = await freshBucket();
    await bindTo(foreign, 'b', otherTarget(foreign.bucket));
    const refused = await call(owner.sites.checkStorageTarget({ site: 'a', target: otherTarget(foreign.bucket) }));
    assert.equal(stepOf(refused, 'empty').code, 'STORAGE_TARGET_FOREIGN');
    const own = await freshBucket();
    await bindTo(own, 'a', otherTarget(own.bucket));
    await own.store.putCreateOnly('blobs/partial', Buffer.from('copied before a stop'));
    const check = await call(owner.sites.checkStorageTarget({ site: 'a', target: otherTarget(own.bucket) }));
    assert.equal(check.ok, false);
    assert.equal(check.ownCopy, false);
    assert.equal(stepOf(check, 'empty').code, 'STORAGE_TARGET_NOT_EMPTY');
    assert.match(stepOf(check, 'empty').message, /earlier copy of this site/);
    assert.equal(stepOf(check, 'write').ok, null, 'nothing is written');
  });

  test("refusals: the site's own storage, another site's, a wrong region, an engine variable", async () => {
    const same = otherTarget(s3Bucket);
    const code = async (site, target) =>
      (await coreErrorOf(owner.sites.checkStorageTarget({ site, target }))).coreError;
    assert.equal((await code('b', same)).code, 'STORAGE_TARGET_SAME');
    assert.equal((await code('a', same)).code, 'STORAGE_TARGET_IN_USE');
    const s3 = { kind: 's3', region: 'nowhere', bucket: 'x-bucket', keyIdEnv: KEY_ID_ENV, secretEnv: SECRET_ENV };
    const region = await code('a', s3);
    assert.deepEqual([region.code, region.fields[0].path], ['STORAGE_TARGET_INVALID', 'target.region']);
    const engine = await code('a', { ...otherTarget('x-bucket'), keyIdEnv: 'FOLIWAKE_TOKEN' });
    assert.deepEqual([engine.code, engine.fields[0].path], ['STORAGE_TARGET_INVALID', 'target.keyIdEnv']);
    assert.equal((await code('a', { kind: 'local' })).code, 'STORAGE_TARGET_SAME', 'local to local is one place');
    const noLocal = (await code('b', { kind: 'local' })).code;
    assert.equal(noLocal, 'STORAGE_LOCAL_UNAVAILABLE', 'no local template and no installation folder');
  });

  test("moving to the installation's own disk without a local template: made later, free space checked", async () => {
    // A fresh installation whose sites are on S3: its data folder has no `storage` folder yet.
    const home = path.join(project.root, 'storage-home');
    const localStorageRoot = pathToFileURL(home).href;
    const options = { configFile: project.file, contentFolder: null, debug: false, localStorageRoot };
    const homeRuntime = createCliRuntime(options);
    const withHome = createOperatorCaller(homeRuntime);
    const check = await call(withHome.sites.checkStorageTarget({ site: 'b', target: { kind: 'local' } }));
    assert.equal(check.ok, true, JSON.stringify(check.steps));
    assert.equal(stepOf(check, 'reach').ok, true);
    assert.equal(stepOf(check, 'write').ok, null, 'written when the move makes the folder');
    assert.equal(stepOf(check, 'space').ok, true);
    assert.equal(check.needed, 5, 'the size of site b from its last count');
    assert.equal(check.endpoint, null);
    assert.equal(existsSync(home), false, 'the check makes no folder');
    await closeCore(homeRuntime);
  });

  test('no answer and no log line holds a key value', () => {
    const text = JSON.stringify(answers) + logs.join('\n');
    assert.ok(answers.length >= 10);
    for (const value of SECRET_VALUES) assert.equal(text.includes(value), false, 'a key value leaked');
  });
});

describe('a project that lists its sites in its file', () => {
  test('cannot move storage: the summary says why', async () => {
    const project = await makeProject({
      ids: ['f'],
      endpoint: pathToFileURL(path.join(os.tmpdir(), 'foliwake-e1-file')).href,
    });
    const runtime = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
    try {
      await ensureBucket(openStore(project.site('f').store), { create: true });
      const summary = await createOperatorCaller(runtime).sites.storageSummary({ site: 'f' });
      assert.equal(summary.canMove, false);
      assert.equal(summary.moveUnavailable.code, 'SITES_IN_FILE');
    } finally {
      await closeCore(runtime);
      closeLocalStores();
      await project.cleanup();
    }
  });
});

async function seedSiteA(endpoint) {
  const store = openStore({ ...seaweed, endpoint, bucket: 'site-a' });
  await ensureBucket(store, { create: true });
  await store.putCreateOnly('blobs/one', Buffer.from('hello'));
  await store.putCreateOnly('media/two', Buffer.from('world!'));
}

async function bindTo({ store }, site, target) {
  const storageTarget = `http://127.0.0.1:8333/${target.bucket}`;
  const record = {
    schema: 'site-binding/1',
    site,
    storage_target: storageTarget,
    created_at: new Date().toISOString(),
    adopted: false,
  };
  await store.putCreateOnly('site.json', Buffer.from(JSON.stringify(record)), 'application/json');
}

async function allKeys(admin) {
  const keys = [];
  for await (const page of admin.list()) keys.push(...page.map((item) => item.key));
  return keys;
}

/** Counts requests to the local SeaweedFS while it is installed. */
function countRequests() {
  const original = globalThis.fetch;
  let count = 0;
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (String(url).includes('127.0.0.1:8333')) count += 1;
    return original(input, init);
  };
  return { count: () => count, restore: () => (globalThis.fetch = original) };
}
