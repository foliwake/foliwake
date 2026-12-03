// A copy of the hosted-server-shaped configuration (test/fixtures/hosted-server) in a fresh folder.
import { copyFile, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/hosted-server/foliwake.config.json');

export async function hostedCopy() {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-sitesdb-')));
  const file = path.join(dir, 'foliwake.config.json');
  await copyFile(FIXTURE, file);
  return { dir, file };
}

export const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
export const writeJson = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

/** A plain site entry (local store, its own hosts) for a server with managed addresses. */
export function plainSite(id, extra = {}) {
  return { id, code: { root: `./${id}/code`, repository: null }, sources: [{ id: 'pages', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}/content` } }], storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-${id}` }, stateDir: `./${id}/state`, ...extra };
}

/** The organisations sites name must exist (sites.org references organizations.id), as accounts make them. */
export async function ensureOrganizations(file, ids) {
  const { AccountStore } = await import('../../dist/accounts/store.js');
  const accounts = new AccountStore(file);
  for (const id of ids) accounts.ensureOrganization(id, id);
  accounts.close();
}

/** A plugin registry with every shipped connector, google-drive-markdown included (as on the hosted server). */
export async function pluginEnv(dir) {
  const registry = path.join(dir, 'foliwake.plugins.json');
  await writeJson(registry, { version: 1, plugins: ['drupal', 'google-docs', 'git-markdown', 'google-drive-markdown'].map((shipped) => ({ shipped })) });
  return { FOLIWAKE_PLUGINS: registry };
}

/**
 * What the owner's one-time script does on the hosted server (no import command in the engine):
 * every `sites[i]` of the file written with the store's public API, then the file names the store.
 */
export async function moveSitesIntoStore(file, env) {
  const { writeSites } = await import('../../dist/sites/site-writes.js');
  const { openServerSiteStore, serverDatabaseFile } = await import('../../dist/sites/store/open.js');
  const raw = await readJson(file);
  const store = openServerSiteStore(file);
  await ensureOrganizations(serverDatabaseFile(file), [...new Set(raw.sites.map((entry) => entry.org ?? 'default'))]);
  const result = await writeSites({ configFile: file, store, writes: raw.sites.map((entry) => ({ id: entry.id, entry, expect: { absent: true } })), actor: 'operator:migration', action: 'create', env });
  const { sites: _sites, ...rest } = raw;
  await writeJson(file, { ...rest, siteStore: { kind: 'sqlite' } });
  return result;
}

/** The hosted-shaped configuration, its sites in the store. */
export async function hostedServer() {
  const { dir, file } = await hostedCopy();
  const env = await pluginEnv(dir);
  await moveSitesIntoStore(file, env);
  return { dir, file, env };
}
