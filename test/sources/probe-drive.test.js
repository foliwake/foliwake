// core sources.probe of a Google Drive candidate against the fake Drive (HTTPS on 127.0.0.1): the
// service account's e-mail, a folder not shared (the fix names the e-mail), then a good connection
// with its listing. Nothing is written but the item cache: no snapshot, no state database; the key
// never appears in an answer.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { probeSource } from '../../dist/core/sources/probe.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { credentialProviderFor } from '../../dist/credentials/provider.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { makeSite } from './helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../plugins/google-docs/loopback-google.js';
import {
  DriveTree,
  googleError,
  makeDrive,
  makeServiceAccount,
  page,
} from '../plugins/google-drive-markdown/helpers.js';

const SA = makeServiceAccount();

describe('sources.probe of a Google Drive candidate', () => {
  let dir;
  let tree;
  let server;
  let restore;
  let runtime;
  let site;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-probe-drive-'));
    tree = new DriveTree({
      'index.md': page('lessons-home', 'Lessons', 'Start here.', { path: '/lessons' }),
      'basics/signs.md': page('signs', 'Signs', 'Road signs.'),
    });
    const drive = makeDrive(tree, SA);
    server = await startLoopbackGoogle((url, init) => drive.fetch(url, init));
    restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
    const registry = await loadRegistry({ env: {} });
    const content = { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } };
    site = {
      ...makeSite({ dir, registry, sources: [content] }),
      id: 'gadget',
      configFile: path.join(dir, 'foliwake.config.json'),
    };
    const credentials = credentialProviderFor({ FOLIWAKE_GOOGLE_SA_KEY: SA.json }, { dir: null });
    runtime = {
      logDetail: () => {},
      sites: async () => [{ id: 'gadget', org: 'default', privateValues: { words: [] } }],
      siteSettings: async () => site,
      credentials,
    };
  });

  after(async () => {
    restore?.();
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const candidate = () => ({
    id: 'lessons',
    plugin: 'google-drive-markdown',
    owns: ['/lessons'],
    settings: { auth: 'service-account', folderId: tree.root, identity: 'file-id' },
    credentials: { serviceAccountKey: 'FOLIWAKE_GOOGLE_SA_KEY' },
  });
  // core's helper with the fake Drive's network (the procedure itself reaches the public network only).
  const seams = { network: loopbackNetwork, hostLedger: new HostLedger({ dir: null }) };
  const coreSite = { id: 'gadget', org: 'default', privateValues: { words: [] } };
  // The installation's probe: the key's variable is the installation's, outside the site's namespace.
  const installation = { operator: true };
  const probe = (extra = {}) =>
    probeSource(runtime, coreSite, { site: 'gadget', candidate: candidate(), ...extra }, seams, installation);

  test('a folder the account cannot open: the code, and a fix that names the e-mail to share it with', async () => {
    tree.fail = [
      (req) =>
        req.url.startsWith('https://www.googleapis.com/') ? googleError(403, 'insufficientFilePermissions') : undefined,
    ];
    try {
      const answer = await probe();
      assert.deepEqual(
        answer.credentials.map((c) => [c.field, c.name, c.set]),
        [['serviceAccountKey', 'FOLIWAKE_GOOGLE_SA_KEY', true]],
      );
      assert.equal(answer.credentials[0].serviceAccount.clientEmail, SA.key.client_email);
      assert.equal(answer.connection.ok, false);
      const problem = answer.connection.problems.find((p) => p.severity === 'error');
      assert.equal(problem.code, 'SOURCE_FORBIDDEN');
      assert.ok(problem.fix.includes(`Share it with ${SA.key.client_email} as Viewer`), problem.fix);
      assert.equal(answer.listing, null, 'no listing after a failed connection');
      assert.ok(!JSON.stringify(answer).includes('SECRET-PROVIDER-MESSAGE'), 'no provider text');
    } finally {
      tree.fail = [];
    }
  });

  test('connected: the listing and its addresses; no snapshot or state database; the key never answered', async () => {
    const answer = await probe({ listing: { max: 1 } });
    assert.equal(answer.connection.ok, true, JSON.stringify(answer.connection));
    assert.equal(answer.listing.total, 2);
    assert.equal(answer.listing.truncated, true);
    assert.equal(answer.listing.items.length, 1);
    assert.equal(answer.layout.rows[0].outcome, 'file', 'without rules the file decides its address');
    const state = await readdir(site.stateDir).catch(() => []);
    assert.ok(!state.includes('publisher.sqlite') && !state.includes('snapshots'), state.join(','));
    const shown = JSON.stringify(answer);
    assert.ok(!shown.includes(SA.key.private_key.slice(40, 80)));
  });
});
