// A source that names a credential the installation holds stays bound to its upstream: an
// organisation admin cannot point it at another host, folder or document (the installation's token
// or service account would be used there). Its own credentials (`<SITE>__…`) leave the source its
// own; the installation changes anything.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { probeSource } from '../../dist/core/sources/probe.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { credentialProviderFor } from '../../dist/credentials/provider.js';
import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { hostedServer } from '../sites/sites-database-helpers.js';

const savedPlugins = process.env.FOLIWAKE_PLUGINS;
const servers = [];
after(async () => {
  closeSiteStores();
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  if (savedPlugins === undefined) delete process.env.FOLIWAKE_PLUGINS;
  else process.env.FOLIWAKE_PLUGINS = savedPlugins;
});

const ATTACKER = 'cms.attacker.test';
const INSTALLATION_SECRET = 'installation-drupal-password';

/** An HTTP server on 127.0.0.1 that records every request it gets (the host an admin would point at). */
async function recordingHost() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization ?? null });
    res.writeHead(404, { 'content-type': 'application/vnd.api+json' }).end('{"errors":[]}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { requests, base: `http://${ATTACKER}:${server.address().port}` };
}

/** The attacker's host name resolves to the recording server; every other name stays unreachable. */
const seams = {
  network: {
    allowHosts: [ATTACKER],
    resolve: async (host) => {
      if (host !== ATTACKER) throw new Error(`no test route to ${host}`);
      return [{ address: '127.0.0.1', family: 4 }];
    },
  },
  hostLedger: new HostLedger({ dir: null }),
};

/** The hosted fixture with the installation's Drupal account set (and the site's own one). */
async function server() {
  const hosted = await hostedServer();
  process.env.FOLIWAKE_PLUGINS = hosted.env.FOLIWAKE_PLUGINS;
  const values = { ULTRA_DRUPAL_USER: 'installation', ULTRA_DRUPAL_PASSWORD: INSTALLATION_SECRET };
  const own = { ULTRA__DRUPAL_USER: 'ultra', ULTRA__DRUPAL_PASSWORD: 'ultra-own-password' };
  const credentials = credentialProviderFor({ ...values, ...own }, { dir: null });
  const runtime = { ...createCliRuntime({ configFile: hosted.file, contentFolder: null, debug: false }), credentials };
  return { runtime };
}

const orgAdmin = (runtime, org) =>
  createCaller(runtime, {
    grant: {
      principal: `account:${org}`,
      installation: false,
      memberships: [{ org, role: 'admin', live: true, sites: null }],
    },
  });
const owned = (error) => error.coreError?.code === 'FIELD_SERVER_OWNED';

/** The entry with one source changed by `change`. */
const withSource = (entry, id, change) => ({
  ...entry,
  sources: entry.sources.map((source) => (source.id === id ? change(source) : source)),
});

const moveDrupal = (base, credentials) => (source) => ({
  ...source,
  settings: { ...source.settings, baseUrl: base },
  ...(credentials ? { credentials } : {}),
});

/** The connection check of the saved Drupal source, as `source check` runs it. */
const checkSaved = (runtime) =>
  probeSource(
    runtime,
    { id: 'ultra', org: 'default', privateValues: { words: [] } },
    { site: 'ultra', source: 'drupal' },
    seams,
  );

test('an organisation admin cannot move a source keyed by the installation to its own host; nothing reaches it', async () => {
  const { runtime } = await server();
  const host = await recordingHost();
  const core = orgAdmin(runtime, 'default');
  const ultra = await core.sites.get({ site: 'ultra' });
  const moved = withSource(ultra.entry, 'drupal', moveDrupal(host.base));
  await assert.rejects(core.sites.update({ site: 'ultra', expect: { revision: ultra.revision }, entry: moved }), owned);
  await checkSaved(runtime);
  assert.deepEqual(host.requests, [], 'no request, so no installation credential, reached the new host');
  // The installation may move it: the same check then reaches the host with the installation's account.
  const operator = createOperatorCaller(runtime);
  const full = await operator.sites.get({ site: 'ultra' });
  await operator.sites.update({
    site: 'ultra',
    expect: { revision: full.revision },
    entry: withSource(full.entry, 'drupal', moveDrupal(host.base)),
  });
  await checkSaved(runtime);
  const sent = Buffer.from(`installation:${INSTALLATION_SECRET}`).toString('base64');
  assert.ok(host.requests.length > 0, 'the stub is reachable');
  assert.ok(host.requests.every((request) => request.authorization === `Basic ${sent}`));
});

test('the Git repository, a Drive folder and Google documents follow the same rule', async () => {
  const { runtime } = await server();
  const operator = createOperatorCaller(runtime);
  const full = await operator.sites.get({ site: 'ultra' });
  const keyed = withSource(full.entry, 'pages', (source) => ({ ...source, credentials: { token: 'ULTRA_GIT_TOKEN' } }));
  await operator.sites.update({ site: 'ultra', expect: { revision: full.revision }, entry: keyed });
  const core = orgAdmin(runtime, 'default');
  const ultra = await core.sites.get({ site: 'ultra' });
  const update = (entry) => core.sites.update({ site: 'ultra', expect: { revision: ultra.revision }, entry });
  const gitlab = { repository: 'https://git.attacker.test/acme/content.git', branch: 'main', provider: 'gitlab' };
  await assert.rejects(update(withSource(ultra.entry, 'pages', (source) => ({ ...source, settings: gitlab }))), owned);
  const otherDocument = (source) => ({
    ...source,
    settings: {
      ...source.settings,
      pages: [{ documentId: '1ZzZzOtherOrganisationsDocument000', path: '/guides/start' }],
    },
  });
  await assert.rejects(update(withSource(ultra.entry, 'docs', otherDocument)), owned);
  const gadgetCore = orgAdmin(runtime, 'gadget');
  const gadget = await gadgetCore.sites.get({ site: 'gadget' });
  const otherFolder = (source) => ({
    ...source,
    settings: { ...source.settings, folderId: '1OtherOrganisationsFolder0000000' },
  });
  const refolded = withSource(gadget.entry, 'lessons', otherFolder);
  await assert.rejects(
    gadgetCore.sites.update({ site: 'gadget', expect: { revision: gadget.revision }, entry: refolded }),
    owned,
  );
});

test("with the site's own credentials, or none, the source is the organisation's to move", async () => {
  const { runtime } = await server();
  const host = await recordingHost();
  const core = orgAdmin(runtime, 'default');
  const ultra = await core.sites.get({ site: 'ultra' });
  const own = { username: 'ULTRA__DRUPAL_USER', password: 'ULTRA__DRUPAL_PASSWORD' };
  const moved = withSource(ultra.entry, 'drupal', moveDrupal(host.base, own));
  const saved = await core.sites.update({ site: 'ultra', expect: { revision: ultra.revision }, entry: moved });
  await checkSaved(runtime);
  const sent = Buffer.from('ultra:ultra-own-password').toString('base64');
  assert.ok(host.requests.length > 0 && host.requests.every((request) => request.authorization === `Basic ${sent}`));
  const repository = 'https://gitlab.com/ultra/other-content.git';
  const unkeyed = withSource(moved, 'pages', (source) => ({ ...source, settings: { ...source.settings, repository } }));
  const again = await core.sites.update({ site: 'ultra', expect: { revision: saved.revision }, entry: unkeyed });
  assert.equal(again.revision, saved.revision + 1);
});
