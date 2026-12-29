// A server checkout's `origin` follows the site's repository (src/sites/repository.ts alignCheckoutOrigin):
// a checkout made from a bundle without a repository gets one when the site names it later, through
// sites.update and before `code deploy --rev` fetches; an origin naming another repository is never replaced.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';

import { createOperatorCaller } from '../../dist/core/index.js';
import { fetchUrlOf } from '../../dist/publish/git-fetch.js';
import { withCheckout } from '../../dist/core/code/checkout.js';
import { followRepository } from '../../dist/core/sites/repository-origin.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { writeSites } from '../../dist/sites/site-writes.js';
import { alignCheckoutOrigin, originAddress, verifyRepositoryBinding } from '../../dist/sites/repository.js';
import { closeSiteStores, openServerSiteStore } from '../../dist/sites/store/open.js';
import { hostedServer, plainSite } from './sites-database-helpers.js';

after(() => closeSiteStores());

const git = async (cwd, ...args) => (await promisify(execFile)('git', args, { cwd })).stdout.trim();
const SITE = 'https://github.com/example/site';

async function checkout() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-origin-'));
  const root = path.join(dir, 'code');
  await mkdir(root);
  await git(root, 'init', '-q');
  return { dir, root };
}

test('a missing origin is added; one naming the previous repository is replaced; another is left alone', async () => {
  const { dir, root } = await checkout();
  try {
    assert.equal(await alignCheckoutOrigin({ codeRoot: root, repository: SITE }), 'added');
    assert.equal(await git(root, 'remote', 'get-url', 'origin'), SITE);
    assert.equal((await verifyRepositoryBinding({ codeRoot: root, repository: SITE })).mode, 'remote');
    assert.equal(await alignCheckoutOrigin({ codeRoot: root, repository: 'git@github.com:example/site.git' }), 'kept');
    const moved = 'https://github.com/example/moved';
    assert.equal(await alignCheckoutOrigin({ codeRoot: root, repository: moved }), 'foreign', 'no previous: not replaced');
    assert.equal(await alignCheckoutOrigin({ codeRoot: root, repository: moved, previous: SITE }), 'changed');
    assert.equal(await git(root, 'remote', 'get-url', 'origin'), moved);
    assert.equal(await alignCheckoutOrigin({ codeRoot: path.join(dir, 'none'), repository: SITE }), 'no-checkout');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the origin of a checkout never gets a secret', async () => {
  const { dir, root } = await checkout();
  try {
    const secret = [
      'https://a:not-real@github.com/x/y',
      'git@github.com:x/y?k=not-real',
      'https://github.com/x/y#not-real',
    ];
    for (const repository of secret) {
      await assert.rejects(alignCheckoutOrigin({ codeRoot: root, repository }), (error) => {
        assert.equal(error.code, 'CODE_REPOSITORY_INVALID');
        return !error.message.includes('not-real');
      });
    }
    await assert.rejects(git(root, 'config', '--get', 'remote.origin.url'), 'nothing was written');
    await alignCheckoutOrigin({ codeRoot: root, repository: 'https://not-real@github.com/example/site' });
    assert.equal(await git(root, 'config', '--get', 'remote.origin.url'), SITE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an `@` in the path of a repository is no user, and an address without a secret stays as it is', async () => {
  const { dir, root } = await checkout();
  const repository = 'git@host.example:team@company/project.git';
  try {
    assert.equal(await alignCheckoutOrigin({ codeRoot: root, repository }), 'added');
    assert.equal(await git(root, 'config', '--get', 'remote.origin.url'), repository);
    assert.equal(fetchUrlOf(repository), 'https://host.example/team@company/project.git');
    const plain = 'https://host.example/team/project.git';
    assert.equal(originAddress('https:///reader@host.example/team/project.git'), plain);
    const ssh = 'ssh://git@host.example:2222/team/project';
    assert.equal(originAddress(ssh), ssh);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the origin changes only alone with the checkout; of two changes at once the last one stays', async () => {
  const { dir, root } = await checkout();
  try {
    const [first, second, third] = ['one', 'two', 'three'].map((name) => `https://github.com/example/${name}`);
    await alignCheckoutOrigin({ codeRoot: root, repository: first });
    const site = { id: 's', codeRoot: root, stateDir: path.join(dir, 'state'), repository: third };
    const runtime = { siteSettings: async () => site, freshSiteSettings: async () => site, logDetail: assert.fail };
    const entry = (repository) => ({ code: { repository } });
    const origin = () => git(root, 'config', '--get', 'remote.origin.url');
    let changes;
    await withCheckout(site, async () => {
      const later = followRepository(runtime, 's', entry(second), entry(third));
      const earlier = followRepository(runtime, 's', entry(first), entry(second));
      changes = Promise.all([later, earlier]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(await origin(), first, 'both wait');
    });
    await changes;
    assert.equal(await origin(), third);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sites.update with a new code.repository gives the site's checkout its origin", async () => {
  const { dir, file, env } = await hostedServer();
  const root = path.join(dir, 'late', 'code');
  await mkdir(root, { recursive: true });
  await git(root, 'init', '-q');
  const store = openServerSiteStore(file);
  const entry = plainSite('late', { org: 'gadget' });
  await writeSites({ configFile: file, store, writes: [{ id: 'late', entry, expect: { absent: true } }], actor: 'test', action: 'create', env });
  const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
  const core = createOperatorCaller(runtime);
  const got = await core.sites.get({ site: 'late' });
  const secret = { ...got.entry, code: { ...got.entry.code, repository: 'git@github.com:example/site?k=not-real' } };
  const refused = core.sites.update({ site: 'late', expect: { revision: got.revision }, entry: secret });
  await assert.rejects(refused, (error) => !error.message.includes('not-real'));
  assert.equal((await core.sites.get({ site: 'late' })).revision, got.revision, 'nothing was saved');
  const next = { ...got.entry, code: { ...got.entry.code, repository: SITE } };
  await core.sites.update({ site: 'late', expect: { revision: got.revision }, entry: next });
  assert.equal(await git(root, 'remote', 'get-url', 'origin'), SITE);
});
