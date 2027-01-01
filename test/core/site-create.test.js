// `sites.create` end to end: a server configuration
// with a `provisioning` template, the CLI's runtime over it, the real local store.
// A site is registered, its bucket created, its checkout cloned from a Git bundle
// and release 1 made; refusals register nothing; a failed attempt is undone and
// the same request then succeeds.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { createWorkspace } from '../integration/helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { asRole, coreErrorOf } from './helpers.js';

const run = promisify(execFile);
const store = localStoreConfig();
const prefix = `foliwake-test-sc${randomBytes(3).toString('hex')}`;
const admin = asRole('acme', 'admin');

describe('sites.create', { timeout: 120_000, skip: SKIP_STORE }, () => {
  let dir;
  let file;
  let workspace;
  let bundle;
  let commit;
  let refused;
  const buckets = new Set();

  async function writeConfig({ provisioning = true, createBucket = true } = {}) {
    const raw = {
      version: 1,
      addresses: { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' },
      sites: [],
      ...(provisioning ? { provisioning: { sitesDir: 'sites', stateDir: 'state', storage: { endpoint: store.endpoint, region: store.region, bucket: `${prefix}-{site}`, accessKeyEnv: 'SC_TEST_ACCESS_KEY', secretKeyEnv: 'SC_TEST_SECRET_KEY', createBucket } } } : { sites: [{ id: 'other', code: { root: 'x', repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: 'x' } }], storage: { endpoint: store.endpoint, bucket: `${prefix}-other` }, stateDir: 'state/other' }] }),
    };
    await writeFile(file, `${JSON.stringify(raw, null, 2)}\n`);
  }

  const caller = (grant) => {
    const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
    return { core: createCaller(runtime, { grant }), runtime };
  };

  async function createAndWait(core, input) {
    const accepted = await core.sites.create({ expect: { absent: true }, ...input });
    assert.equal(accepted.kind, 'create');
    return core.operations.wait({ site: input.site, id: accepted.id, until: 'commit', timeoutMs: 60_000 });
  }

  before(async () => {
    process.env.SC_TEST_ACCESS_KEY = store.accessKeyId;
    process.env.SC_TEST_SECRET_KEY = store.secretAccessKey;
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-site-create-'));
    file = path.join(dir, 'foliwake.config.json');
    await writeConfig();
    workspace = await createWorkspace();
    commit = await workspace.git('rev-parse', 'HEAD');
    const bundleFile = path.join(dir, 'project.bundle');
    await run('git', ['bundle', 'create', '--quiet', bundleFile, 'HEAD'], { cwd: workspace.cwd });
    bundle = (await readFile(bundleFile)).toString('base64');
    // Site code that release 1 refuses, for the attempts that fail in the last step.
    await writeFile(workspace.file('site.yaml'), 'version: 1\nnonsense: true\n');
    const refusedCommit = await workspace.commit('site code with an unknown key');
    const refusedFile = path.join(dir, 'refused.bundle');
    await run('git', ['bundle', 'create', '--quiet', refusedFile, 'HEAD'], { cwd: workspace.cwd });
    refused = { bundle: (await readFile(refusedFile)).toString('base64'), commit: refusedCommit };
  });
  after(async () => {
    for (const bucket of buckets) await deleteTestBucket({ ...store, bucket }).catch(() => {});
    await workspace?.remove();
    await rm(dir, { recursive: true, force: true });
  });

  test('an organisation admin creates a site: registered in the file, bucket created, release 1 from the bundle, operation recorded', async () => {
    buckets.add(`${prefix}-shop`);
    const { core, runtime } = caller(admin);
    try {
      const done = await createAndWait(core, { site: 'shop', code: { bundle, commit } });
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      assert.equal(done.result.org, 'acme');
      assert.equal(done.result.bucketCreated, true);
      assert.equal(done.result.releaseOne.state, 'done');
      assert.equal(done.result.releaseOne.commit, commit);
      assert.match(done.result.releaseOne.siteRelease, /^sr_/);
      assert.equal(done.result.addresses.live, 'http://shop--acme.live.test');
      assert.deepEqual(done.steps.map((s) => s.state), ['succeeded', 'succeeded', 'succeeded']);
      // No path, bucket or endpoint in what the client sees.
      const text = JSON.stringify(done);
      assert.doesNotMatch(text, new RegExp(prefix));
      assert.doesNotMatch(text, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

      const raw = JSON.parse(await readFile(file, 'utf8'));
      assert.deepEqual(raw.sites.map((s) => [s.id, s.org]), [['shop', 'acme']]);
      const live = await createS3Store({ ...store, bucket: `${prefix}-shop` }).get('refs/live.json');
      assert.equal(live.status, 'ok');
      const status = await core.sites.status({ site: 'shop' });
      assert.equal(status.live.site_release, done.result.releaseOne.siteRelease);
      const listed = await core.operations.list({ site: 'shop' });
      assert.deepEqual(listed.operations.map((o) => o.kind), ['create']);
      assert.equal((await stat(path.join(dir, 'sites/shop/frontend/content'))).isDirectory(), true, 'the checkout holds the project pages');
    } finally {
      await closeCore(runtime);
    }
  });

  test('the same id again is SITE_EXISTS; nothing changes', async () => {
    const before = await readFile(file, 'utf8');
    const { core, runtime } = caller(admin);
    try {
      const failure = await coreErrorOf(core.sites.create({ site: 'shop', expect: { absent: true } }));
      assert.equal(failure.coreError.code, 'SITE_EXISTS');
      assert.equal(await readFile(file, 'utf8'), before);
    } finally {
      await closeCore(runtime);
    }
  });

  test('a retry key answers its own operation again and never runs the work twice; another key is SITE_EXISTS', async () => {
    buckets.add(`${prefix}-keyed`);
    const { core, runtime } = caller(admin);
    try {
      const input = { site: 'keyed', code: { bundle, commit }, expect: { absent: true }, idempotencyKey: 'connect-key-0001' };
      const first = await core.sites.create(input);
      const done = await core.operations.wait({ site: 'keyed', id: first.id, until: 'commit', timeoutMs: 60_000 });
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      const replay = await core.sites.create(input);
      assert.equal(replay.id, first.id);
      assert.equal((await coreErrorOf(core.sites.create({ ...input, code: null }))).coreError.code, 'IDEMPOTENCY_CONFLICT');
      assert.equal((await coreErrorOf(core.sites.create({ ...input, idempotencyKey: 'connect-key-0002' }))).coreError.code, 'SITE_EXISTS');
      assert.equal((await core.operations.list({ site: 'keyed' })).operations.length, 1);
      assert.equal((await core.sites.status({ site: 'keyed' })).live.generation, 1);
    } finally {
      await closeCore(runtime);
    }
  });

  test('only an admin of the organisation may create; refusals register nothing', async () => {
    const before = await readFile(file, 'utf8');
    for (const [grant, code] of [
      [null, 'UNAUTHORIZED'],
      [asRole('acme', 'developer', { live: true }), 'ROLE_FORBIDS'],
      [asRole('acme', 'admin', { sites: ['shop'] }), 'ROLE_FORBIDS'],
      [asRole('other-org', 'admin'), 'FORBIDDEN'],
    ]) {
      const { core, runtime } = caller(grant);
      try {
        const failure = await coreErrorOf(core.sites.create({ site: 'nope', org: 'acme', expect: { absent: true } }));
        assert.equal(failure.coreError.code, code, JSON.stringify(grant));
      } finally {
        await closeCore(runtime);
      }
    }
    assert.equal(await readFile(file, 'utf8'), before);
  });

  test('expect is required and the id must fit a host label', async () => {
    const { core, runtime } = caller(admin);
    try {
      assert.equal((await coreErrorOf(core.sites.create({ site: 'nope' }))).coreError.code, 'INVALID_INPUT');
      assert.equal((await coreErrorOf(core.sites.create({ site: 'much-too-long-id', expect: { absent: true } }))).coreError.code, 'INVALID_INPUT');
    } finally {
      await closeCore(runtime);
    }
  });

  test('a failed attempt undoes its bucket and keeps the registration and the failed row; the same request then succeeds', async () => {
    buckets.add(`${prefix}-half`);
    const { core, runtime } = caller(admin);
    try {
      // A commit the bundle does not hold: the checkout step fails after the bucket was created.
      const failed = await createAndWait(core, { site: 'half', code: { bundle, commit: 'f'.repeat(40) } });
      assert.equal(failed.state, 'failed');
      assert.equal(failed.error.code, 'CODE_BUNDLE_INVALID');
      assert.deepEqual(failed.steps.map((s) => s.state), ['succeeded', 'failed', 'pending']);
      await assert.rejects(ensureBucket(createS3Store({ ...store, bucket: `${prefix}-half` }), { create: false }), (error) => error.kind === 'missing_bucket', 'the created bucket is gone');
      const listed = (await core.sites.list()).sites.map((s) => s.id);
      assert.ok(listed.includes('half'), 'the registration stays');
      assert.equal(JSON.parse(await readFile(path.join(dir, 'state/half/creation.json'), 'utf8')).state, 'failed');

      const again = await createAndWait(core, { site: 'half', code: { bundle, commit } });
      assert.equal(again.state, 'succeeded', JSON.stringify(again.error));
      assert.equal(again.result.releaseOne.state, 'done');
      assert.equal((await core.operations.list({ site: 'half' })).operations.length, 2);
    } finally {
      await closeCore(runtime);
    }
  });

  const s3 = (site) => createS3Store({ ...store, bucket: `${prefix}-${site}` });
  const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
  const noBucket = (error) => error.kind === 'missing_bucket';

  test('code that release 1 refuses, then at once the good code: one bucket is left, bound to this state', async () => {
    buckets.add(`${prefix}-again`);
    const { core, runtime } = caller(admin);
    try {
      const failed = await createAndWait(core, { site: 'again', code: refused });
      assert.equal(failed.state, 'failed');
      assert.equal(failed.error.code, 'CODE_RELEASE_INVALID');
      await assert.rejects(ensureBucket(s3('again'), { create: false }), noBucket, 'the created bucket is gone');
      assert.equal((await json(path.join(dir, 'state/again/creation.json'))).bucketCreated, false);

      const done = await createAndWait(core, { site: 'again', code: { bundle, commit } });
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      assert.equal(done.result.bucketCreated, true);
      assert.equal((await s3('again').get('refs/live.json')).status, 'ok');
      const inBucket = JSON.parse((await s3('again').get('site.json')).body.toString());
      const ofState = await json(path.join(dir, 'state/again/site-binding.json'));
      assert.equal(inBucket.site, 'again');
      assert.equal(inBucket.created_at, ofState.created_at, 'the bucket carries the moment of this state');
    } finally {
      await closeCore(runtime);
    }
  });

  test('a bucket of the operator: a failed attempt removes only its own binding, then goes on', async () => {
    buckets.add(`${prefix}-given`);
    await writeConfig({ createBucket: false });
    const { core, runtime } = caller(admin);
    try {
      await ensureBucket(s3('given'), { create: true });
      await s3('given').putCreateOnly('operator/keep.txt', Buffer.from('kept'), 'text/plain');
      const failed = await createAndWait(core, { site: 'given', code: refused });
      assert.equal(failed.state, 'failed');
      assert.equal((await s3('given').get('operator/keep.txt')).status, 'ok', 'the bucket and its object stay');
      assert.equal((await s3('given').get('site.json')).status, 'missing', 'the binding of this attempt is gone');

      const done = await createAndWait(core, { site: 'given', code: { bundle, commit } });
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      assert.equal(done.result.bucketCreated, false);
      assert.equal((await s3('given').get('operator/keep.txt')).body.toString(), 'kept');
    } finally {
      await closeCore(runtime);
      await writeConfig();
    }
  });

  test('a binding another installation wrote into the bucket is never removed by a failed attempt', async () => {
    buckets.add(`${prefix}-theirs`);
    const { core, runtime } = caller(admin);
    try {
      const failed = await createAndWait(core, { site: 'theirs', code: refused });
      assert.equal(failed.state, 'failed');
      // Another installation makes the bucket of that name and binds it to its own state, at another moment.
      const ours = await json(path.join(dir, 'state/theirs/site-binding.json'));
      const other = { ...ours, schema: 'site-binding/1', created_at: '2001-01-01T00:00:00.000Z' };
      await ensureBucket(s3('theirs'), { create: true });
      await s3('theirs').putCreateOnly('site.json', Buffer.from(JSON.stringify(other)), 'application/json');
      await s3('theirs').putCreateOnly('pages/keep.txt', Buffer.from('kept'), 'text/plain');

      const again = await createAndWait(core, { site: 'theirs', code: refused });
      assert.equal(again.state, 'failed');
      assert.equal((await s3('theirs').get('pages/keep.txt')).status, 'ok');
      const left = JSON.parse((await s3('theirs').get('site.json')).body.toString());
      assert.equal(left.created_at, other.created_at);
    } finally {
      await closeCore(runtime);
    }
  });

  test('without code the site is created and release 1 waits', async () => {
    buckets.add(`${prefix}-empty`);
    const { core, runtime } = caller(admin);
    try {
      const done = await createAndWait(core, { site: 'empty' });
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      assert.deepEqual(done.result.releaseOne, { state: 'waiting' });
      assert.deepEqual(done.steps.map((s) => s.state), ['succeeded', 'skipped', 'skipped']);
      assert.equal((await createS3Store({ ...store, bucket: `${prefix}-empty` }).get('refs/live.json')).status, 'missing');
    } finally {
      await closeCore(runtime);
    }
  });

  test('a server without a provisioning template does not create sites', async () => {
    const saved = await readFile(file, 'utf8');
    await writeConfig({ provisioning: false });
    const { core, runtime } = caller(admin);
    try {
      assert.equal((await coreErrorOf(core.sites.create({ site: 'nope', expect: { absent: true } }))).coreError.code, 'SITES_CREATE_UNAVAILABLE');
    } finally {
      await closeCore(runtime);
      await writeFile(file, saved);
    }
  });
});
