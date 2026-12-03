// Tenant isolation of site entries: an organisation admin can point no source
// at a path on the server, and can name no credential variable of another site.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { credentialPrefixOf } from '../../dist/core/sites/tenant-rules.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { writeSites } from '../../dist/sites/site-writes.js';
import { closeSiteStores, openServerSiteStore } from '../../dist/sites/store/open.js';
import { hostedServer, plainSite } from '../sites/sites-database-helpers.js';

const saved = process.env.FOLIWAKE_PLUGINS;
after(() => {
  closeSiteStores();
  if (saved === undefined) delete process.env.FOLIWAKE_PLUGINS;
  else process.env.FOLIWAKE_PLUGINS = saved;
});

let server;
before(async () => {
  server = await hostedServer();
  // Core loads the plugin registry from the process environment, as a server does.
  process.env.FOLIWAKE_PLUGINS = server.env.FOLIWAKE_PLUGINS;
  await writeSites({ configFile: server.file, store: openServerSiteStore(server.file), writes: [{ id: 'notes', entry: plainSite('notes', { org: 'gadget' }), expect: { absent: true } }], actor: 'test', action: 'create', env: server.env });
});

const admin = (org) => createCaller(createCliRuntime({ configFile: server.file, contentFolder: null, debug: false }), { grant: { principal: `account:${org}`, installation: false, memberships: [{ org, role: 'admin', live: true, sites: null }] } });
const owned = (error) => error.coreError?.code === 'FIELD_SERVER_OWNED';

test('the root of a local source, changed or in a new source, is the installation\'s', async () => {
  const core = admin('gadget');
  const notes = await core.sites.get({ site: 'notes' });
  const moved = { ...notes.entry, sources: [{ ...notes.entry.sources[0], settings: { root: '/srv/other-org/private-content' } }] };
  await assert.rejects(core.sites.update({ site: 'notes', expect: { revision: notes.revision }, entry: moved }), owned);
  const extra = { ...notes.entry, sources: [{ ...notes.entry.sources[0], owns: ['=/', '/a'] }, { id: 'more', plugin: 'local-markdown', owns: ['/b'], settings: { root: '/srv/other-org' } }] };
  await assert.rejects(core.sites.update({ site: 'notes', expect: { revision: notes.revision }, entry: extra }), owned);
  // The installation may.
  const operator = createOperatorCaller(createCliRuntime({ configFile: server.file, contentFolder: null, debug: false }));
  const full = await operator.sites.get({ site: 'notes' });
  const relocated = { ...full.entry, sources: [{ ...full.entry.sources[0], settings: { root: './notes/other-content' } }] };
  assert.equal((await operator.sites.update({ site: 'notes', expect: { revision: full.revision }, entry: relocated })).revision, full.revision + 1);
});

test('other settings of a remote source stay the organisation\'s, with its own credentials', async () => {
  const core = admin('default');
  const ultra = await core.sites.get({ site: 'ultra' });
  // The fixture's Drupal account is the installation's: a new address takes the site's own (test/core/source-upstream-tenant.test.js).
  const own = { username: 'ULTRA__DRUPAL_USER', password: 'ULTRA__DRUPAL_PASSWORD' };
  const sources = ultra.entry.sources.map((source) => (source.id === 'drupal' ? { ...source, settings: { ...source.settings, baseUrl: 'https://cms.example.test' }, credentials: own } : source));
  const saved = await core.sites.update({ site: 'ultra', expect: { revision: ultra.revision }, entry: { ...ultra.entry, sources } });
  assert.equal(saved.revision, ultra.revision + 1);
});

test('a credential variable outside the site\'s namespace is refused; its own namespace passes', async () => {
  const core = admin('gadget');
  const gadget = await core.sites.get({ site: 'gadget' });
  const withKey = (name) => ({ ...gadget.entry, sources: [{ ...gadget.entry.sources[0], credentials: { serviceAccountKey: name } }] });
  for (const name of ['OTHER_ORG_TOKEN', 'ULTRA_GOOGLE_SA_KEY', 'GADGET_DRIVE_SA_KEY_2', 'GADGET__']) {
    await assert.rejects(core.sites.update({ site: 'gadget', expect: { revision: gadget.revision }, entry: withKey(name) }), owned, name);
  }
  await assert.rejects(core.sites.update({ site: 'gadget', expect: { revision: gadget.revision }, entry: { ...gadget.entry, previewTokenEnv: 'ULTRA_PREVIEW_TOKEN' } }), owned);
  const own = await core.sites.update({ site: 'gadget', expect: { revision: gadget.revision }, entry: withKey('GADGET__DRIVE_SA_KEY') });
  assert.equal(own.revision, gadget.revision + 1);
});

test('a name the installation set stays in its own field; it cannot be moved to another', async () => {
  const core = admin('default');
  const ultra = await core.sites.get({ site: 'ultra' });
  // Kept where it is (ultra's cache names FOLIWAKE_DEV_*): the save passes.
  assert.ok((await core.sites.update({ site: 'ultra', expect: { revision: ultra.revision }, entry: { ...ultra.entry, previewTokenEnv: 'ULTRA__PREVIEW_TOKEN' } })).revision > ultra.revision);
  const now = await core.sites.get({ site: 'ultra' });
  await assert.rejects(core.sites.update({ site: 'ultra', expect: { revision: now.revision }, entry: { ...now.entry, previewTokenEnv: 'FOLIWAKE_DEV_PURGE_TOKEN' } }), owned);
  const docs = (name) => ({ ...now.entry, sources: now.entry.sources.map((source) => (source.id === 'docs' ? { ...source, credentials: { serviceAccountKey: name } } : source)) });
  await assert.rejects(core.sites.update({ site: 'ultra', expect: { revision: now.revision }, entry: docs('ULTRA_DRUPAL_PASSWORD') }), owned, 'another source\'s credential');
});

test('site namespaces are disjoint (foo and foo-bar; every id of up to 5 characters from a, b, -)', () => {
  assert.equal(credentialPrefixOf('foo'), 'FOO__');
  assert.equal(credentialPrefixOf('foo-bar'), 'FOO_BAR__');
  assert.ok(!'FOO_BAR__PREVIEW_TOKEN'.startsWith(credentialPrefixOf('foo')));
  assert.equal(credentialPrefixOf('a--b'), null);
  assert.equal(credentialPrefixOf('a-'), null);
  const ids = [];
  const grow = (id) => {
    if (/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) ids.push(id);
    if (id.length < 5) for (const c of ['a', 'b', '-']) grow(id + c);
  };
  grow('');
  const prefixes = ids.map((id) => [id, credentialPrefixOf(id)]).filter(([, prefix]) => prefix !== null);
  assert.ok(prefixes.length > 100);
  for (const [a, pa] of prefixes) for (const [b, pb] of prefixes) if (a !== b) assert.ok(!pb.startsWith(pa), `${a} (${pa}) and ${b} (${pb}) overlap`);
});

const invalidOrOwned = (error) => ['SITE_CONFIG_INVALID', 'FIELD_SERVER_OWNED'].includes(error.coreError?.code);

test('an organisation points neither the cache nor an app hook at an internal address', async () => {
  const core = admin('gadget');
  const gadget = await core.sites.get({ site: 'gadget' });
  const update = (entry) => core.sites.update({ site: 'gadget', expect: { revision: gadget.revision }, entry });
  // `cache.url` is the installation's (the top level of the server's configuration), never a site's.
  for (const url of ['http://127.0.0.1:6081', 'http://[::ffff:7f00:1]:6081', 'http://10.0.0.5']) {
    await assert.rejects(update({ ...gadget.entry, cache: { ...gadget.entry.cache, url } }), invalidOrOwned, url);
  }
  const hook = (url) => ({ provider: 'app', id: 'shop-app', url, secretEnv: 'GADGET__APP_HOOK_SECRET' });
  for (const url of ['https://[::ffff:7f00:1]/hook', 'https://[64:ff9b::a00:1]/hook', 'http://localhost:3000/hook']) {
    await assert.rejects(update({ ...gadget.entry, cache: { providers: [hook(url)] } }), invalidOrOwned, url);
  }
  const saved = await update({ ...gadget.entry, cache: { providers: [hook('https://shop.example/hook')] } });
  assert.equal(saved.revision, gadget.revision + 1);
});
