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
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { writeSites } from '../../dist/sites/site-writes.js';
import { alignCheckoutOrigin, verifyRepositoryBinding } from '../../dist/sites/repository.js';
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

test('no password reaches the configuration of a checkout', async () => {
  const { dir, root } = await checkout();
  try {
    const forms = [
      ['https://someone:not-real@github.com/example/site?key=not-real#x', SITE],
      ['ssh://git:not-real@github.com/example/other', 'ssh://git@github.com/example/other'],
      ['git:not-real@github.com:example/third', 'github.com:example/third'],
      ['git@github.com:example/fourth', 'git@github.com:example/fourth'],
    ];
    let previous = null;
    for (const [repository, written] of forms) {
      await alignCheckoutOrigin({ codeRoot: root, repository, previous });
      // As it is in the file: `remote get-url` applies the person's own rewrites of addresses.
      assert.equal(await git(root, 'config', '--get', 'remote.origin.url'), written);
      assert.equal((await verifyRepositoryBinding({ codeRoot: root, repository })).mode, 'remote');
      previous = repository;
    }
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
  const next = { ...got.entry, code: { ...got.entry.code, repository: SITE } };
  await core.sites.update({ site: 'late', expect: { revision: got.revision }, entry: next });
  assert.equal(await git(root, 'remote', 'get-url', 'origin'), SITE);
});
