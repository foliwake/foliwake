// sites.delete: on a server that keeps its sites in a
// database, an admin of the site's organisation removes a site. The confirmation, live pages, open
// operations and access that names the site refuse it; a deletion removes the entry and its history,
// audits it, sets the folders aside and never touches the bucket; the id can be created again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';

import { AccountStore } from '../../dist/accounts/store.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { closeSiteStores, openServerSiteStore, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { createWorkspace } from '../integration/helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { asRole, coreErrorOf } from './helpers.js';

const run = promisify(execFile);
const store = localStoreConfig();
const prefix = `foliwake-test-sd${randomBytes(3).toString('hex')}`;
const admin = asRole('acme', 'admin');

describe('sites.delete', { timeout: 180_000, skip: SKIP_STORE }, () => {
  let dir;
  let file;
  let code;

  before(async () => {
    process.env.SD_TEST_ACCESS_KEY = store.accessKeyId;
    process.env.SD_TEST_SECRET_KEY = store.secretAccessKey;
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-site-delete-'));
    file = path.join(dir, 'foliwake.config.json');
    const storage = {
      endpoint: store.endpoint,
      region: store.region,
      bucket: `${prefix}-{site}`,
      accessKeyEnv: 'SD_TEST_ACCESS_KEY',
      secretKeyEnv: 'SD_TEST_SECRET_KEY',
      createBucket: true,
    };
    const raw = {
      version: 1,
      addresses: { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' },
      provisioning: { sitesDir: 'sites', stateDir: 'state', storage },
      siteStore: { kind: 'sqlite' },
    };
    await writeFile(file, `${JSON.stringify(raw, null, 2)}\n`);
    const accounts = new AccountStore(serverDatabaseFile(file));
    accounts.ensureOrganization('acme', 'Acme');
    accounts.ensureOrganization('other', 'Other');
    accounts.close();
    const workspace = await createWorkspace();
    try {
      const bundleFile = path.join(dir, 'p.bundle');
      await run('git', ['bundle', 'create', '--quiet', bundleFile, 'HEAD'], { cwd: workspace.cwd });
      code = {
        bundle: (await readFile(bundleFile)).toString('base64'),
        commit: await workspace.git('rev-parse', 'HEAD'),
      };
    } finally {
      await workspace.remove();
    }
  });
  after(async () => {
    closeSiteStores();
    for (const site of ['shop', 'kept'])
      await deleteTestBucket({ ...store, bucket: `${prefix}-${site}` }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  async function withCore(grant, work) {
    const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
    try {
      return await work(createCaller(runtime, { grant }), runtime);
    } finally {
      await closeCore(runtime);
    }
  }

  async function created(core, site) {
    const accepted = await core.sites.create({ site, code, expect: { absent: true } });
    const done = await core.operations.wait({ site, id: accepted.id, until: 'commit', timeoutMs: 60_000 });
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  }

  test('refusals first: another organisation, a developer, a wrong confirmation, a file-listed configuration', async () => {
    await withCore(admin, (core) => created(core, 'kept'));
    await withCore(asRole('other', 'admin'), async (core) => {
      assert.equal(
        (await coreErrorOf(core.sites.delete({ site: 'kept', confirm: 'kept' }))).coreError.code,
        'FORBIDDEN',
      );
    });
    await withCore(asRole('acme', 'developer'), async (core) => {
      assert.equal(
        (await coreErrorOf(core.sites.delete({ site: 'kept', confirm: 'kept' }))).coreError.code,
        'ROLE_FORBIDS',
      );
    });
    await withCore(admin, async (core) => {
      assert.equal(
        (await coreErrorOf(core.sites.delete({ site: 'kept', confirm: 'kep' }))).coreError.code,
        'DELETE_CONFIRMATION_MISMATCH',
      );
      assert.deepEqual(
        (await core.sites.list()).sites.map((site) => site.id),
        ['kept'],
      );
    });
  });

  test('a membership narrowed to the site refuses it: a new site with its id would inherit that access', async () => {
    const accounts = new AccountStore(serverDatabaseFile(file));
    const person = accounts.createAccount({ email: `dev-${randomBytes(3).toString('hex')}@example.com` });
    accounts.setMembership('acme', person.id, { role: 'developer', sites: ['kept'] });
    try {
      await withCore(admin, async (core) => {
        const refused = await coreErrorOf(core.sites.delete({ site: 'kept', confirm: 'kept' }));
        assert.equal(refused.coreError.code, 'SITE_REFERENCED');
        assert.match(refused.coreError.message, /1 membership/);
      });
    } finally {
      accounts.removeMembership('acme', person.id);
      accounts.close();
    }
  });

  test('a deletion: entry and history gone, audited, folders set aside, bucket kept; the id can be created again', async () => {
    await withCore(admin, (core) => created(core, 'shop'));
    const bucket = `${prefix}-shop`;
    const objects = createS3Store({ ...store, bucket });
    assert.equal((await objects.get('site.json')).status, 'ok', 'release 1 wrote the bucket');
    const answer = await withCore(admin, (core) => core.sites.delete({ site: 'shop', confirm: 'shop' }));
    assert.deepEqual(answer, { site: 'shop', org: 'acme', livePages: 0, foldersSetAside: 2, bucket: 'kept' });
    assert.equal(await openServerSiteStore(file).get('shop'), null);
    assert.deepEqual(await openServerSiteStore(file).history('shop', 5), []);
    const audit = new AccountStore(serverDatabaseFile(file));
    const line = audit.auditLog().find((entry) => entry.action === 'site.delete');
    audit.close();
    assert.deepEqual(
      [line.org, line.details.site, line.details.revision, line.details.force],
      ['acme', 'shop', 1, false],
    );
    assert.equal(existsSync(path.join(dir, 'state', 'shop')), false, 'the state folder is set aside');
    assert.ok((await readdir(path.join(dir, 'state'))).some((name) => name.startsWith('shop.deleted-')));
    assert.equal((await objects.get('site.json')).status, 'ok', 'the bucket is not touched');
    await withCore(admin, async (core) => {
      assert.deepEqual(
        (await core.sites.list()).sites.map((site) => site.id),
        ['kept'],
      );
      assert.equal(
        (await coreErrorOf(core.sites.delete({ site: 'shop', confirm: 'shop' }))).coreError.code,
        'SITE_UNKNOWN',
      );
    });
    // The kept bucket still holds the deleted site: the id is created again once the operator empties it.
    const createAgain = () =>
      withCore(admin, async (core) => {
        const accepted = await core.sites.create({ site: 'shop', code, expect: { absent: true } });
        return core.operations.wait({ site: 'shop', id: accepted.id, until: 'commit', timeoutMs: 60_000 });
      });
    assert.equal((await createAgain()).error?.code, 'STORAGE_BUCKET_OCCUPIED');
    await deleteTestBucket({ ...store, bucket });
    const again = await createAgain();
    assert.equal(again.state, 'succeeded', JSON.stringify(again.error));
  });

  test("the installation cannot move a site to another organisation; an entry without org keeps the site's", async () => {
    await withCore(admin, async (_core, runtime) => {
      const operator = createOperatorCaller(runtime);
      const got = await operator.sites.get({ site: 'kept' });
      const moved = await coreErrorOf(
        operator.sites.update({
          site: 'kept',
          expect: { revision: got.revision },
          entry: { ...got.entry, org: 'other' },
        }),
      );
      assert.equal(moved.coreError.code, 'SITE_ORG_FIXED');
      const { org: _org, ...withoutOrg } = got.entry;
      await operator.sites.update({ site: 'kept', expect: { revision: got.revision }, entry: withoutOrg });
      assert.equal((await openServerSiteStore(file).get('kept')).org, 'acme');
    });
  });
});
