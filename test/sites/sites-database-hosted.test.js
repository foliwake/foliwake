// The hosted server's two sites (a fixture with the keys of /opt/foliwake/site/foliwake.config.json),
// written with the store's public API exactly as the owner's one-time script will: every service
// then resolves exactly the sites it resolved from the file.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { loadProjectConfig } from '../../dist/sites/config.js';
import { closeSiteStores, openServerSiteStore } from '../../dist/sites/store/open.js';
import { hostedCopy, moveSitesIntoStore, pluginEnv, readJson, writeJson } from './sites-database-helpers.js';

after(() => closeSiteStores());

const resolved = (project) => [...project.sites.values()].map(({ configFile: _f, ...site }) => site);

test('written with writeSites (expect absent, org from each entry): the same resolved sites, revision 1 each', async () => {
  const { dir, file } = await hostedCopy();
  const env = await pluginEnv(dir);
  const fromFile = resolved(await loadProjectConfig({ file, env: {} }));
  const written = await moveSitesIntoStore(file, env);
  assert.deepEqual(written, { revision: 1, sites: { ultra: 1, gadget: 1 } });
  const project = await loadProjectConfig({ file, env: {} });
  assert.equal(project.siteStore?.kind, 'sqlite');
  assert.equal(project.sitesRevision, 1);
  assert.deepEqual(resolved(project), fromFile);
  const store = openServerSiteStore(file);
  assert.deepEqual((await store.list()).sites.map((site) => [site.id, site.org, site.revision]), [['ultra', 'default', 1], ['gadget', 'gadget', 1]]);
  assert.deepEqual((await store.history('gadget', 5)).map((each) => [each.action, each.actor]), [['create', 'operator:migration']]);
  assert.equal(project.sites.get('ultra').addresses.historyUrlPattern, 'https://r-<release>--ultra.history.example.net');
  assert.deepEqual(project.sites.get('gadget').imageResize, { by: 'cdn', cdnBase: 'https://media.gadget.example' });
});

test('a server file with both "sites" and "siteStore" is refused', async () => {
  const { file } = await hostedCopy();
  const raw = await readJson(file);
  await writeJson(file, { ...raw, siteStore: { kind: 'sqlite' } });
  await assert.rejects(loadProjectConfig({ file, env: {} }), (error) => error.problems.some((p) => /"sites" and "siteStore" together/.test(p)));
});
