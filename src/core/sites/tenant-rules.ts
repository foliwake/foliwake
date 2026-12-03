// What an organisation admin may not set in a site's stored entry beyond the installation's fields:
//  - a path on the server: every `server-path` setting of a source, as its plugin
//    declares it (a local folder could be another organisation's content);
//  - a source's `operator` settings (private hosts, ports, limits);
//  - a credential variable of someone else. A new name must be in the site's own
//    namespace, `<SITE>__…` (site id upper-cased, `-` as `_`, then two underscores;
//    example: `EXAMPLE__DRIVE_KEY`). Two sites' namespaces never overlap: a body
//    holds no `__` and does not end in `_` (a site id with `--` or a final `-` has
//    no namespace), so one `<SITE>__` can only be a prefix of another if the ids
//    are equal (test/core/site-entries-tenants.test.js checks it exhaustively on short ids). A name the installation set
//    stays usable in the field it was set in, never moved to another one;
//  - the settings of a source that names a credential the installation set: they say where the
//    credential is sent (a repository host, a Drupal address, a Drive folder, documents), so
//    moving the source would hand the installation's token or service account to another
//    upstream. The organisation replaces such a credential with its own name first.
// The installation is not bound by these rules.
import { isDeepStrictEqual } from 'node:util';

import { serverPathSettings, sourcesOf, storedSource } from '../../sites/source-settings.js';
import type { JsonObject } from '../../sites/store/types.js';
import type { PluginRegistry } from '../../sources/registry.js';
import { refusal } from '../errors.js';

const isObject = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The namespace of a site's credential variables, or null when its id has `--` or ends in `-` (an organisation then names none). */
export function credentialPrefixOf(siteId: string): string | null {
  const body = siteId.toUpperCase().replaceAll('-', '_');
  return body.includes('__') || body.endsWith('_') ? null : `${body}__`;
}

const providerName = (provider: JsonObject): string =>
  provider.provider === 'app' && typeof provider.id === 'string' ? `app:${provider.id}` : String(provider.provider);

/** Every credential variable an entry names, by the field it is in (storage keys aside: those are the installation's). */
function credentialFields(entry: JsonObject): Map<string, string> {
  const fields = new Map<string, unknown>([['previewTokenEnv', entry.previewTokenEnv]]);
  const cache = isObject(entry.cache) ? entry.cache : {};
  fields.set('cache.zoneIdEnv', cache.zoneIdEnv).set('cache.purgeTokenEnv', cache.purgeTokenEnv);
  for (const provider of Array.isArray(cache.providers) ? cache.providers.filter(isObject) : []) {
    for (const key of ['zoneIdEnv', 'purgeTokenEnv', 'secretEnv']) {
      fields.set(`cache.providers(${providerName(provider)}).${key}`, provider[key]);
    }
  }
  for (const source of sourcesOf(entry)) {
    for (const [slot, name] of Object.entries(isObject(source.credentials) ? source.credentials : {})) fields.set(`sources(${String(source.id)}:${String(source.plugin)}).credentials.${slot}`, name);
  }
  return new Map([...fields].filter((field): field is [string, string] => typeof field[1] === 'string'));
}

const owned = (message: string) => refusal('FIELD_SERVER_OWNED', 'forbidden', message);

/** A name outside the site's namespace: only the installation can have set it. */
function installationName(name: string, prefix: string | null): boolean {
  return prefix === null || !name.startsWith(prefix) || name.length === prefix.length;
}

/** The credential names of a source that the installation set (its slots name them). */
function installationCredentials(source: JsonObject, prefix: string | null): string[] {
  const names = Object.values(isObject(source.credentials) ? source.credentials : {});
  return names.filter((name): name is string => typeof name === 'string' && installationName(name, prefix));
}

/** Changed settings of a source keyed by the installation: refused (see the rules above). */
function refuseUpstreamMove(where: string, source: JsonObject, before: JsonObject | undefined, prefix: string | null) {
  if (before === undefined || isDeepStrictEqual(source.settings, before.settings)) return;
  const held = installationCredentials(source, prefix);
  if (held.length === 0) return;
  const own = prefix ? `${prefix}…` : 'a name of its own';
  throw owned(
    `${where}: its settings say where the installation's credential ${held.join(', ')} is sent, so only the ` +
      `installation changes them. Name the site's own credential (${own}) in the same change, or ask the installation.`,
  );
}

export function refuseOrganisationOverreach(siteId: string, current: JsonObject, requested: JsonObject, registry: PluginRegistry): void {
  const prefix = credentialPrefixOf(siteId);
  for (const source of sourcesOf(requested)) {
    const before = storedSource(source, current);
    if (isDeepStrictEqual(source, before)) continue;
    const where = `"sources" (${String(source.id)})`;
    const sameId = sourcesOf(current).find((other) => other.id === source.id);
    if (!isDeepStrictEqual(source.operator, sameId?.operator)) throw owned(`${where}: "operator" is set by the installation, not by the organisation.`);
    const paths = serverPathSettings(source, registry);
    if (paths === null) throw owned(`${where}: plugin ${JSON.stringify(source.plugin)} is not available on this server, so its settings cannot be told apart; the installation changes this source.`);
    const was = new Map(before ? (serverPathSettings(before, registry) ?? []) : []);
    for (const [at, value] of paths) {
      if (!was.has(at) || !isDeepStrictEqual(was.get(at), value)) throw owned(`${where}: "settings.${at}" is a path on the server; the installation sets it.`);
    }
    refuseUpstreamMove(where, source, before, prefix);
  }
  const before = credentialFields(current);
  for (const [field, name] of credentialFields(requested)) {
    if (before.get(field) === name) continue; // set by the installation, kept in its own field
    if (installationName(name, prefix)) throw owned(`${field}: ${name} is not a credential variable of this site; an organisation names only ${prefix ? `${prefix}…` : 'none for this site id'}, the installation names others.`);
  }
}
