// Every site of a server is served on the same listeners, so a host a site lists is a host it
// answers on. An organisation admin may keep, remove or set its site's own managed addresses
// (`<site>--<org>.<liveDomain>`, `<site>.<previewDomain>`, branch hosts under the preview
// domain), never another host: that could be another organisation's domain or a future site's
// managed name already pointing at the server. The installation sets any host.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { hostedServer } from '../sites/sites-database-helpers.js';

const savedPlugins = process.env.FOLIWAKE_PLUGINS;
after(() => {
  closeSiteStores();
  if (savedPlugins === undefined) delete process.env.FOLIWAKE_PLUGINS;
  else process.env.FOLIWAKE_PLUGINS = savedPlugins;
});

let runtime;
before(async () => {
  const server = await hostedServer();
  process.env.FOLIWAKE_PLUGINS = server.env.FOLIWAKE_PLUGINS;
  runtime = createCliRuntime({ configFile: server.file, contentFolder: null, debug: false });
});

const gadgetAdmin = () =>
  createCaller(runtime, {
    grant: {
      principal: 'account:gadget',
      installation: false,
      memberships: [{ org: 'gadget', role: 'admin', live: true, sites: null }],
    },
  });

/** Saves the change at the current revision; answers the refusal code or 'saved'. */
async function save(core, change) {
  const got = await core.sites.get({ site: 'gadget' });
  return core.sites.update({ site: 'gadget', expect: { revision: got.revision }, entry: change(got.entry) }).then(
    () => 'saved',
    (error) => error.coreError?.code ?? String(error),
  );
}

const set = (key, value) => (entry) => ({ ...entry, [key]: value });
const without =
  (...keys) =>
  (entry) =>
    Object.fromEntries(Object.entries(entry).filter(([key]) => !keys.includes(key)));

test('an organisation admin claims no other host', async () => {
  const core = gadgetAdmin();
  const claims = [
    ['liveHosts', ['www.other-org.example']],
    ['liveHosts', ['gadget--gadget.live.example.net', 'ultra.live.example.net']],
    ['liveHosts', ['shop--gadget.live.example.net']],
    ['liveAliases', ['www.other-org.example']],
    ['liveUrl', 'https://www.other-org.example'],
    ['previewBaseHost', 'shop.preview.example.net'],
    ['previewUrl', 'https://ultra.preview.example.net'],
    ['branchHostDomain', 'other-org.example'],
  ];
  for (const [key, value] of claims) assert.equal(await save(core, set(key, value)), 'FIELD_SERVER_OWNED', key);
});

test("an organisation admin keeps, sets or removes its site's managed addresses", async () => {
  const core = gadgetAdmin();
  assert.equal(await save(core, set('liveHosts', ['gadget--gadget.live.example.net'])), 'saved');
  assert.equal(await save(core, set('liveUrl', 'https://gadget--gadget.live.example.net')), 'saved');
  assert.equal(await save(core, set('previewBaseHost', 'gadget.preview.example.net')), 'saved');
  assert.equal(await save(core, set('previewUrl', 'https://gadget.preview.example.net')), 'saved');
  assert.equal(await save(core, set('branchHostDomain', null)), 'saved');
  assert.equal(await save(core, set('branchHostDomain', 'preview.example.net')), 'saved');
  assert.equal(await save(core, set('previewTokenEnv', 'GADGET__PREVIEW_TOKEN')), 'saved', 'kept as they are');
  const managed = without('liveHosts', 'liveUrl', 'previewBaseHost', 'previewUrl');
  assert.equal(await save(core, managed), 'saved');
});

test('the installation sets any host', async () => {
  const operator = createOperatorCaller(runtime);
  assert.equal(await save(operator, set('liveHosts', ['www.gadget.example'])), 'saved');
  assert.equal(await save(operator, set('liveUrl', 'https://www.gadget.example')), 'saved');
  // An organisation admin keeps the installation's custom host as it is.
  assert.equal(await save(gadgetAdmin(), set('previewTokenEnv', 'GADGET__OTHER_TOKEN')), 'saved');
});
