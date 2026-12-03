// sites.create on a server that keeps its sites in a database (`"siteStore"`, #119):
// the new site is written to the store with `expect: absent` by the one validated
// write, its organisation must exist, its revision history names who created it, the
// file is not touched, and services that follow the store are nudged at once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';

import { AccountStore } from '../../dist/accounts/store.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { listenForSiteChanges } from '../../dist/sites/notify.js';
import { closeSiteStores, openServerSiteStore, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { createWorkspace } from '../integration/helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { asRole, coreErrorOf } from './helpers.js';

const run = promisify(execFile);
const store = localStoreConfig();
const prefix = `foliwake-test-cs${randomBytes(3).toString('hex')}`;

describe('sites.create into the site database', { timeout: 180_000, skip: SKIP_STORE }, () => {
  let dir;
  let file;
  let code;

  before(async () => {
    process.env.CS_TEST_ACCESS_KEY = store.accessKeyId;
    process.env.CS_TEST_SECRET_KEY = store.secretAccessKey;
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-create-store-'));
    file = path.join(dir, 'foliwake.config.json');
    const provisioning = { sitesDir: 'sites', stateDir: 'state', storage: { endpoint: store.endpoint, region: store.region, bucket: `${prefix}-{site}`, accessKeyEnv: 'CS_TEST_ACCESS_KEY', secretKeyEnv: 'CS_TEST_SECRET_KEY', createBucket: true } };
    await writeFile(file, `${JSON.stringify({ version: 1, addresses: { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' }, provisioning, siteStore: { kind: 'sqlite' } }, null, 2)}\n`);
    const accounts = new AccountStore(serverDatabaseFile(file));
    accounts.ensureOrganization('acme', 'Acme');
    accounts.close?.();
    const workspace = await createWorkspace();
    try {
      const bundleFile = path.join(dir, 'p.bundle');
      await run('git', ['bundle', 'create', '--quiet', bundleFile, 'HEAD'], { cwd: workspace.cwd });
      code = { bundle: (await readFile(bundleFile)).toString('base64'), commit: await workspace.git('rev-parse', 'HEAD') };
    } finally {
      await workspace.remove();
    }
  });
  after(async () => {
    closeSiteStores();
    await deleteTestBucket({ ...store, bucket: `${prefix}-shop` }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  test('the site goes into the store (not the file), with its creator in its history; followers are nudged; it is served without a restart', async () => {
    const before = await readFile(file, 'utf8');
    let nudged = 0;
    const listener = await listenForSiteChanges(openServerSiteStore(file), () => (nudged += 1));
    const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
    const core = createCaller(runtime, { grant: asRole('acme', 'admin') });
    try {
      // A running runtime lists no site yet; the same one sees the new site afterwards (no restart).
      assert.deepEqual((await core.sites.list()).sites, []);
      const accepted = await core.sites.create({ site: 'shop', code, expect: { absent: true } });
      const done = await core.operations.wait({ site: 'shop', id: accepted.id, until: 'commit', timeoutMs: 60_000 });
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      assert.equal(done.result.releaseOne.state, 'done');
      assert.equal(await readFile(file, 'utf8'), before, 'the server file is unchanged');
      const stored = await openServerSiteStore(file).get('shop');
      assert.equal(stored.org, 'acme');
      assert.equal(stored.revision, 1);
      const [created] = await openServerSiteStore(file).history('shop', 5);
      assert.deepEqual([created.action, created.actor], ['create', 'account:acc_u1']);
      assert.deepEqual((await core.sites.list()).sites.map((site) => site.id), ['shop']);
      assert.equal((await createS3Store({ ...store, bucket: `${prefix}-shop` }).get('refs/live.json')).status, 'ok');
      for (let i = 0; i < 50 && nudged === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(nudged > 0, 'a service following the store was nudged');
      assert.equal((await coreErrorOf(core.sites.create({ site: 'shop', expect: { absent: true } }))).coreError.code, 'SITE_EXISTS');
    } finally {
      await listener.close();
      await closeCore(runtime);
    }
  });

  test('an organisation the server does not have is refused, and nothing is stored', async () => {
    const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
    try {
      const core = createCaller(runtime, { grant: { principal: 'operator:cli', installation: true, memberships: [] } });
      assert.equal((await coreErrorOf(core.sites.create({ site: 'ghostsite', org: 'ghost', expect: { absent: true } }))).coreError.code, 'SITE_ORG_UNKNOWN');
      assert.equal(await openServerSiteStore(file).get('ghostsite'), null);
      await assert.rejects(readFile(path.join(dir, 'state/ghostsite/creation.json')), { code: 'ENOENT' }, 'the refused registration left no mark');
    } finally {
      await closeCore(runtime);
    }
  });

  test('two identical creates at once: one registers, the other is refused, and nothing of the winner is removed', async () => {
    const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
    const core = createCaller(runtime, { grant: asRole('acme', 'admin') });
    try {
      const results = await Promise.allSettled([0, 1].map(() => core.sites.create({ site: 'twin', code, expect: { absent: true } })));
      const won = results.filter((r) => r.status === 'fulfilled');
      assert.equal(won.length, 1, JSON.stringify(results.map((r) => r.reason?.coreError?.code ?? r.value?.state)));
      assert.ok(['SITE_EXISTS', 'SITE_CREATION_BUSY'].includes(results.find((r) => r.status === 'rejected').reason.coreError.code));
      const done = await core.operations.wait({ site: 'twin', id: won[0].value.id, until: 'commit', timeoutMs: 60_000 });
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      const creation = JSON.parse(await readFile(path.join(dir, 'state/twin/creation.json'), 'utf8'));
      assert.deepEqual([creation.state, creation.operation], ['done', won[0].value.id], "the winner's mark is intact");
    } finally {
      await closeCore(runtime);
      await deleteTestBucket({ ...store, bucket: `${prefix}-twin` }).catch(() => {});
    }
  });
});
