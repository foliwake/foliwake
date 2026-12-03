// A Google Drive sync whose service-account key is a stored credential (credentials.set), not an
// environment variable; a replaced key is used by the next sync, with no restart and no new
// registry. The fake Drive is served over HTTPS on 127.0.0.1 (google-docs/loopback-google.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createOperatorCaller } from '../../dist/core/index.js';
import { credentialProviderFor } from '../../dist/credentials/provider.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { dbIn, cleanupAll, setup } from '../publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../plugins/google-docs/loopback-google.js';
import { DriveTree, makeDrive, makeServiceAccount, page } from '../plugins/google-drive-markdown/helpers.js';

const FIRST = makeServiceAccount();
const SECOND = makeServiceAccount();

describe('google-drive-markdown with its key from the credentials folder', () => {
  let ws;
  let site;
  let registry;
  let server;
  let restore;
  let accounts;
  let credentialsDir;
  const ledger = new HostLedger({ dir: null });
  const logs = [];

  before(async () => {
    ({ ws } = await setup().then((ready) => {
      ready.publisher.close();
      return ready;
    }));
    credentialsDir = path.join(await mkdtemp(path.join(os.tmpdir(), 'foliwake-drive-key-')), 'credentials');
    const tree = new DriveTree({ 'index.md': page('lessons-home', 'Lessons', 'Start here.', { path: '/lessons' }) });
    accounts = [FIRST];
    const drive = makeDrive(tree, accounts);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    registry = await loadRegistry({ env: {} });
    const lessons = {
      id: 'lessons',
      plugin: 'google-drive-markdown',
      owns: ['/lessons'],
      settings: { auth: 'service-account', folderId: tree.root },
      credentials: { serviceAccountKey: 'FOLIWAKE_GOOGLE_SA_KEY' },
    };
    site = { ...makeSite({ dir: ws, registry, sources: [lessons] }), dbPath: dbIn(ws) };
  });

  after(async () => {
    restore?.();
    await server?.close();
    await rm(path.dirname(credentialsDir), { recursive: true, force: true });
    await cleanupAll();
  });

  // A new resolver for every sync, as every job makes one: nothing is cached between syncs.
  const sync = () =>
    syncSource(site, 'lessons', {
      registry,
      publishedPages: NO_PUBLISHED,
      minFreeBytes: 0,
      hostLedger: ledger,
      network: loopbackNetwork,
      env: {},
      credentials: credentialProviderFor({}, { dir: credentialsDir }),
      log: (level, message) => logs.push(`${level} ${message}`),
    });

  /** The installation's owner stores the key through core, as `foliwake credential set` does. */
  async function storeKey(account) {
    const runtime = {
      logDetail: () => {},
      sites: async () => [],
      siteSettings: async () => site,
      credentials: credentialProviderFor({}, { dir: credentialsDir }),
    };
    const answer = await createOperatorCaller(runtime).credentials.set({
      name: 'FOLIWAKE_GOOGLE_SA_KEY',
      value: account.json,
    });
    assert.equal(answer.serviceAccount.clientEmail, account.key.client_email);
  }

  test('without a stored key the sync is refused with the name and how to set it', async () => {
    const result = await sync();
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'SOURCE_CONFIG_INVALID');
    assert.match(
      result.message,
      /FOLIWAKE_GOOGLE_SA_KEY is not set; set it in the server environment or with `foliwake credential set`/,
    );
  });

  test('a stored key syncs; a replaced key is used by the next sync (no restart)', async () => {
    await storeKey(FIRST);
    const first = await sync();
    assert.equal(first.status, 'selected', `${first.code}: ${first.message}`);
    // Google now knows only the second account: the old key no longer works.
    accounts.splice(0, accounts.length, SECOND);
    await storeKey(SECOND);
    const second = await sync();
    assert.ok(['selected', 'unchanged'].includes(second.status), `${second.code}: ${second.message}`);
    assert.equal(second.code ?? null, null);
    const shown = JSON.stringify([first, second, logs]);
    for (const account of [FIRST, SECOND]) assert.ok(!shown.includes(account.key.private_key.slice(40, 80)));
  });
});
