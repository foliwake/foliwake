// sites.create, however it stopped: the same request goes on and ends with the site. A site that is live, or
// the objects of another site, are never taken or removed. Storage is a folder, so no S3 store is needed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { createWorkspace } from '../integration/helpers.js';
import { asRole, coreErrorOf } from './helpers.js';

const run = promisify(execFile);
const admin = asRole('acme', 'admin');
const STOPPED = fileURLToPath(new URL('./site-create-stopped.mjs', import.meta.url));

describe('sites.create again after it stopped', { timeout: 180_000 }, () => {
  let dir;
  let file;
  let workspace;
  let good;
  let bad;

  async function bundleOf(commit) {
    const bundleFile = path.join(dir, commit + '.bundle');
    await run('git', ['bundle', 'create', '--quiet', bundleFile, 'HEAD'], { cwd: workspace.cwd });
    return { bundle: (await readFile(bundleFile)).toString('base64'), commit };
  }

  /** An installation of its own (folders and state beside `configFile`) on the one storage folder of these tests. */
  async function writeConfig(configFile, createBucket = true) {
    const endpoint = pathToFileURL(path.join(dir, 'storage')).href;
    const addresses = { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' };
    const storage = { endpoint, bucket: 'fw-{site}', createBucket };
    const provisioning = { sitesDir: 'sites', stateDir: 'state', storage };
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, JSON.stringify({ version: 1, addresses, sites: [], provisioning }, null, 2) + '\n');
    return configFile;
  }

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-create-again-'));
    file = path.join(dir, 'foliwake.config.json');
    await writeConfig(file);
    workspace = await createWorkspace();
    good = await bundleOf(await workspace.git('rev-parse', 'HEAD'));
    await writeFile(workspace.file('site.yaml'), 'version: 1\nnonsense: true\n');
    bad = await bundleOf(await workspace.commit('site code with an unknown key'));
  });
  after(async () => {
    closeLocalStores();
    await workspace?.remove();
    await rm(dir, { recursive: true, force: true });
  });

  /** A server process of its own: what it holds open ends with it. */
  async function server(work, configFile = file) {
    const runtime = createCliRuntime({ configFile, contentFolder: null, debug: false });
    try {
      return await work(createCaller(runtime, { grant: admin }));
    } finally {
      await closeCore(runtime);
    }
  }

  const request = (site, code) => ({ expect: { absent: true }, site, code });

  async function create(core, site, code) {
    const accepted = await core.sites.create(request(site, code));
    return core.operations.wait({ site, id: accepted.id, until: 'commit', timeoutMs: 60_000 });
  }

  async function created(core, site) {
    const done = await create(core, site, good);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
    assert.equal(done.result.releaseOne.state, 'done');
    const status = await core.sites.status({ site });
    assert.equal(status.live.site_release, done.result.releaseOne.siteRelease);
    return done;
  }

  const bucket = (site) => path.join(dir, 'storage', 'fw-' + site);
  const state = (site, name) => path.join(dir, 'state', site, name);

  test('site code that release 1 refuses: nothing is left outside the state, the same request goes on', async () => {
    await server(async (core) => {
      const failed = await create(core, 'refused', bad);
      assert.equal(failed.state, 'failed');
      assert.equal(failed.error.code, 'CODE_RELEASE_INVALID');
      assert.deepEqual(
        failed.steps.map((step) => step.state),
        ['succeeded', 'succeeded', 'failed'],
      );
      assert.equal(existsSync(bucket('refused')), false, 'the bucket this attempt made is gone');
      assert.equal(existsSync(path.join(dir, 'sites/refused/frontend')), false, 'the checkout is gone');
      assert.equal(JSON.parse(await readFile(state('refused', 'creation.json'), 'utf8')).state, 'failed');
      await created(core, 'refused');
      assert.equal((await core.operations.list({ site: 'refused' })).operations.length, 2);
    });
  });

  test('a commit the bundle does not hold: the same request with the right one goes on', async () => {
    await server(async (core) => {
      const failed = await create(core, 'checkout', { ...good, commit: 'f'.repeat(40) });
      assert.equal(failed.error.code, 'CODE_BUNDLE_INVALID');
      assert.equal(existsSync(bucket('checkout')), false);
      await created(core, 'checkout');
    });
  });

  for (const where of ['storage', 'open', 'init']) {
    test(`a server killed during the creation (${where}): the same request goes on by itself`, async () => {
      const site = 'k-' + where;
      const stopped = run(process.execPath, [STOPPED, file, JSON.stringify(request(site, good)), where]);
      await assert.rejects(stopped, (error) => error.signal === 'SIGKILL');
      await server(async (core) => {
        const rows = (await core.operations.list({ site })).operations;
        assert.deepEqual(
          rows.map((row) => [row.kind, row.state]),
          [['create', 'running']],
        );
        await created(core, site);
      });
    });
  }

  test('a bucket that holds another site refuses the creation, and nothing of that site is touched', async () => {
    const other = createFilesystemStore({ root: bucket('taken') });
    try {
      const made = { created_at: new Date().toISOString(), adopted: false };
      const binding = { schema: 'site-binding/1', site: 'other', storage_target: 'elsewhere', ...made };
      await other.putCreateOnly('site.json', Buffer.from(JSON.stringify(binding)), 'application/json');
      await other.putCreateOnly('pages/keep.txt', Buffer.from('kept'), 'text/plain');
    } finally {
      other.close();
    }
    await server(async (core) => {
      for (const attempt of [1, 2]) {
        const failed = await create(core, 'taken', good);
        assert.equal(failed.error.code, 'STORAGE_BUCKET_OCCUPIED', 'attempt ' + attempt);
      }
    });
    closeLocalStores();
    const kept = createFilesystemStore({ root: bucket('taken') });
    try {
      assert.equal((await kept.get('pages/keep.txt')).body.toString(), 'kept');
      assert.equal(JSON.parse((await kept.get('site.json')).body.toString()).site, 'other');
    } finally {
      kept.close();
    }
  });

  const json = async (file) => JSON.parse(await readFile(file, 'utf8'));

  /** The binding in the bucket of `site`, read through a store of its own. */
  async function bindingIn(site) {
    closeLocalStores();
    const store = createFilesystemStore({ root: bucket(site) });
    try {
      return JSON.parse((await store.get('site.json')).body.toString());
    } finally {
      store.close();
    }
  }

  test('a second installation on the same storage: a repeated failure never removes its bucket', async () => {
    const second = await writeConfig(path.join(dir, 'second', 'foliwake.config.json'));
    const mark = () => json(state('shared', 'creation.json'));
    await server(async (core) => {
      assert.equal((await create(core, 'shared', bad)).state, 'failed');
      assert.equal(existsSync(bucket('shared')), false, 'the bucket this attempt made is gone');
      assert.equal((await mark()).bucketCreated, false, 'and is no longer noted');
    });
    await server(async (core) => {
      const done = await create(core, 'shared', null);
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      assert.equal(done.result.bucketCreated, true);
    }, second);
    await server(async (core) => {
      assert.equal((await create(core, 'shared', bad)).state, 'failed');
      assert.equal((await mark()).bucketCreated, false);
    });
    assert.equal(existsSync(bucket('shared')), true, 'the bucket of the second installation stays');
    await server(async (core) => {
      const status = await core.sites.status({ site: 'shared' });
      assert.equal(status.live, null, 'its site still waits for release 1, with its storage');
    }, second);
  });

  /** What another installation would hold in the bucket of `site`: its own binding and an object. */
  async function boundByAnother(site) {
    const ours = await json(state(site, 'site-binding.json'));
    const binding = { ...ours, schema: 'site-binding/1', created_at: '2001-01-01T00:00:00.000Z' };
    const store = createFilesystemStore({ root: bucket(site) });
    try {
      await store.putCreateOnly('site.json', Buffer.from(JSON.stringify(binding)), 'application/json');
      await store.putCreateOnly('pages/keep.txt', Buffer.from('kept'), 'text/plain');
    } finally {
      store.close();
    }
    return binding;
  }

  test('a bucket still noted as made, but replaced and bound by another installation, is not removed', async () => {
    const stopped = run(process.execPath, [STOPPED, file, JSON.stringify(request('swapped', bad)), 'open']);
    await assert.rejects(stopped, (error) => error.signal === 'SIGKILL');
    assert.equal((await json(state('swapped', 'creation.json'))).bucketCreated, true);
    await rm(bucket('swapped'), { recursive: true });
    const theirs = await boundByAnother('swapped');
    await server(async (core) => {
      assert.equal((await create(core, 'swapped', bad)).state, 'failed');
      assert.equal((await json(state('swapped', 'creation.json'))).bucketCreated, false);
    });
    assert.deepEqual(await bindingIn('swapped'), theirs);
  });

  test('a bucket still noted as made, but replaced by an empty one of somebody else, is not removed', async () => {
    const stopped = run(process.execPath, [STOPPED, file, JSON.stringify(request('emptied', bad)), 'open']);
    await assert.rejects(stopped, (error) => error.signal === 'SIGKILL');
    await rm(bucket('emptied'), { recursive: true });
    createFilesystemStore({ root: bucket('emptied') }).close();
    await server(async (core) => {
      assert.equal((await create(core, 'emptied', bad)).state, 'failed');
    });
    assert.equal(existsSync(bucket('emptied')), true);
  });

  test('a bucket the operator made is never removed, and the same request goes on in it', async () => {
    const own = await writeConfig(path.join(dir, 'operator', 'foliwake.config.json'), false);
    const operator = createFilesystemStore({ root: bucket('given') });
    try {
      await operator.putCreateOnly('operator/keep.txt', Buffer.from('kept'), 'text/plain');
    } finally {
      operator.close();
    }
    await server(async (core) => {
      assert.equal((await create(core, 'given', bad)).state, 'failed');
      assert.equal((await json(path.join(dir, 'operator/state/given/creation.json'))).bucketCreated, false);
      const done = await created(core, 'given');
      assert.equal(done.result.bucketCreated, false);
    }, own);
    closeLocalStores();
    const kept = createFilesystemStore({ root: bucket('given') });
    try {
      assert.equal((await kept.get('operator/keep.txt')).body.toString(), 'kept');
    } finally {
      kept.close();
    }
  });

  test('release 1 went live and its answer was lost: the site is never undone or created again', async () => {
    const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
    const open = runtime.openPublisher.bind(runtime);
    runtime.openPublisher = async (...args) => {
      const publisher = await open(...args);
      const init = async (...input) => {
        await publisher.init(...input);
        throw new Error('the connection was lost');
      };
      return { ...publisher, init };
    };
    try {
      const core = createCaller(runtime, { grant: admin });
      const stopped = await create(core, 'lost', good);
      assert.equal(stopped.state, 'unknown');
      const refused = await coreErrorOf(core.sites.create(request('lost', good)));
      assert.equal(refused.coreError.code, 'SITE_EXISTS');
    } finally {
      await closeCore(runtime);
    }
    await server(async (core) => {
      const live = (await core.sites.status({ site: 'lost' })).live.site_release;
      assert.match(live, /^sr_/);
      await core.operations.recover({ site: 'lost', waitMs: null });
      const again = await coreErrorOf(core.sites.create(request('lost', good)));
      assert.equal(again.coreError.code, 'SITE_EXISTS');
      assert.equal((await core.sites.status({ site: 'lost' })).live.site_release, live);
      assert.ok(readdirSync(path.join(dir, 'sites/lost/frontend')).length > 0, 'the checkout stays');
    });
  });

  test('another request for the name of a failed creation never takes it over', async () => {
    await server(async (core) => {
      const failed = await create(core, 'typo', bad);
      assert.equal(failed.state, 'failed');
      const other = { ...request('typo', good), repository: 'https://example.com/owner/name' };
      assert.equal((await coreErrorOf(core.sites.create(other))).coreError.code, 'SITE_EXISTS');
      assert.equal(JSON.parse(await readFile(state('typo', 'creation.json'), 'utf8')).state, 'failed');
      await created(core, 'typo');
    });
  });
});
