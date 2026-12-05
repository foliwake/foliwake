// Read views of the admin API: project and site inspection
// (CDN: src/admin/cdn.ts). They read the configuration file and local files only — never
// the network. Credential values are never returned: only variable names and
// whether they are set. Shapes: admin-ui/src/api/types.ts.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { type Env, setting } from '@foliwake/release-formats/brand';
import { readStateBinding } from '../sites/binding.js';
import { ConfigError, type Site, parseProjectConfig } from '../sites/config.js';
import { addressDefaultsProblems } from '../sites/addresses.js';
import { addressView } from './addresses.js';
import { BOUND_FIELDS, type ConfigSnapshot, type JsonObject, isObject, validateCandidate } from './config-file.js';
import { type SourceChecks, registryOf, siteSources } from './sources.js';

export interface CredentialRef {
  env: string;
  status: 'set' | 'missing';
}

export interface Problem {
  code: string;
  message: string;
}

/** One site entry of the file, resolved by the CLI loader on its own, or why it could not be. */
export interface SiteEntry {
  index: number;
  id: string;
  raw: JsonObject;
  site: Site | null;
  problem: Problem | null;
}

/** The file as the dashboard sees it. */
export interface ProjectState {
  snapshot: ConfigSnapshot;
  entries: SiteEntry[];
  /** Problems of the file that belong to no single site (top-level keys, cross-site conflicts). */
  problems: string[];
  listeners: JsonObject;
  cacheUrl: string;
  /** Top-level `addresses` as written (null when absent). */
  addresses: JsonObject | null;
}

const DEFAULT_CACHE_URL = 'http://127.0.0.1:8090';

export const credentialRef = (name: unknown, env: Env): CredentialRef | null =>
  typeof name === 'string' && name ? { env: name, status: env[name] ? 'set' : 'missing' } : null;

// A loader problem of a one-site file, without its `sites[0] (id): ` prefix.
const siteMessage = (problem: string): string => problem.replace(/^sites\[0\](?: \([^)]*\))?: /, '');

/**
 * Resolves every site entry with the CLI loader separately (so one broken
 * site does not hide the others, §3), then the whole file once for
 * cross-site problems.
 */
export async function readProject(snapshot: ConfigSnapshot, env: Env): Promise<ProjectState> {
  const state: ProjectState = { snapshot, entries: [], problems: [], listeners: {}, cacheUrl: setting('CACHE_URL', env) ?? DEFAULT_CACHE_URL, addresses: null };
  if (!snapshot.exists) return state;
  if (snapshot.parseError) {
    state.problems.push(`${snapshot.parseError}. Fix the file in an editor; the dashboard never replaces a file it cannot parse.`);
    return state;
  }
  const raw = snapshot.raw;
  if (!isObject(raw)) {
    state.problems.push('the file must contain a JSON object');
    return state;
  }
  if (isObject(raw.listeners)) state.listeners = raw.listeners;
  if (isObject(raw.cache) && typeof raw.cache.url === 'string') state.cacheUrl = raw.cache.url;
  if (isObject(raw.addresses)) state.addresses = raw.addresses;
  const sites = Array.isArray(raw.sites) ? raw.sites : [];
  const topLevel = new Set<string>();
  for (const [index, entry] of sites.entries()) {
    if (!isObject(entry)) {
      state.problems.push(`sites[${index}] must be an object`);
      continue;
    }
    const id = typeof entry.id === 'string' ? entry.id : `sites[${index}]`;
    const resolved: SiteEntry = { index, id, raw: entry, site: null, problem: null };
    state.entries.push(resolved);
    const attempt = async (file: JsonObject): Promise<Site | string[]> => {
      try {
        const project = await parseProjectConfig({ raw: file, file: snapshot.file, env, localProjects: false });
        return project.sites.get(id) ?? ['not resolved'];
      } catch (error) {
        if (error instanceof ConfigError) return error.problems;
        throw error;
      }
    };
    let result = await attempt({ ...raw, sites: [entry] });
    if (Array.isArray(result) && result.every((p) => !p.startsWith('sites['))) {
      // Only top-level problems: report them once and resolve the site without them.
      for (const p of result) topLevel.add(p);
      // Valid installation addresses still apply (a managed site has no hosts of its own).
      const addresses = raw.addresses !== undefined && addressDefaultsProblems(raw.addresses).length === 0 ? { addresses: raw.addresses } : {};
      result = await attempt({ version: 1, ...addresses, sites: [entry] });
    }
    if (Array.isArray(result)) {
      const own = result.filter((p) => p.startsWith('sites[')).map(siteMessage);
      resolved.problem = { code: 'CONFIG_INVALID', message: (own.length ? own : result).join('; ') };
    } else resolved.site = result;
  }
  state.problems.push(...topLevel);
  // An empty list is the first run (the dashboard offers «Add your first site»), not a broken file.
  if (!Array.isArray(raw.sites)) state.problems.push('"sites" must be a list');
  // Cross-site rules (duplicates, overlaps) of the whole registry, as the CLI applies them.
  if (state.entries.length > 1 && state.entries.every((e) => e.site)) {
    const whole = await validateCandidate({ raw, file: snapshot.file, env });
    for (const p of whole.problems) if (!state.problems.includes(p)) state.problems.push(p);
  }
  return state;
}

/** What this server supports (`ProjectView.features`): content sources are integrated. */
export function features(): { sourceIntegration: true } {
  return { sourceIntegration: true };
}

/** The server creates sites (`provisioning`): `foliwake create … --create-site` works against it. */
function createsSites(snapshot: ConfigSnapshot): boolean {
  return snapshot.exists && isObject(snapshot.raw) && snapshot.raw.provisioning !== undefined;
}

/** `GET /api/project`. */
export function projectView(state: ProjectState) {
  return {
    configFile: state.snapshot.file,
    revision: state.snapshot.revision,
    exists: state.snapshot.exists,
    listeners: state.listeners,
    cacheUrl: state.cacheUrl,
    addresses: state.addresses,
    sites: state.entries.map((e) =>
      e.site && !e.problem
        ? { id: e.id, liveHosts: e.site.liveHosts, previewBaseHost: e.site.previewBaseHost, storageTarget: e.site.storageTarget, addresses: addressView(e.site) }
        : { id: e.id, problem: e.problem ?? { code: 'CONFIG_INVALID', message: 'The site could not be resolved.' } },
    ),
    problems: state.problems,
    createsSites: createsSites(state.snapshot),
    features: features(),
  };
}

// Local binding file of the site's state directory (no network).
async function localBinding(entry: SiteEntry): Promise<{ status: 'bound' | 'unbound' | 'mismatch' | 'unreadable'; message?: string }> {
  if (!entry.site) return { status: 'unreadable', message: 'The site configuration could not be resolved.' };
  try {
    const record = await readStateBinding(entry.site.stateDir);
    if (!record) return { status: 'unbound', message: `No binding in ${entry.site.stateDir} yet (written by release 1, \`foliwake code prepare\`, or \`foliwake site adopt\`).` };
    if (record.site !== entry.site.id || record.storage_target !== entry.site.storageTarget) {
      return { status: 'mismatch', message: `The state directory is bound to site "${record.site}" at ${record.storage_target}.` };
    }
    return { status: 'bound', message: `${path.join(entry.site.stateDir, 'site-binding.json')} names this site and ${record.storage_target}.` };
  } catch (error) {
    return { status: 'unreadable', message: error instanceof Error ? error.message : String(error) };
  }
}

/** The variable naming this site's purge token. With `cache.providers`, the first entry that names one. */
function purgeTokenEnvOf(cache: JsonObject): string | undefined {
  const providers = Array.isArray(cache.providers) ? cache.providers.filter(isObject) : [];
  const candidates = [cache.purgeTokenEnv, ...providers.map((provider) => provider.purgeTokenEnv)];
  return candidates.find((name): name is string => typeof name === 'string' && name !== '');
}

/**
 * Where this site's cache purge token comes from, as the engine's purger
 * decides it (src/cdn/purger.ts cachePurger, src/sites/config.ts):
 * `variable`: the site names `cache.purgeTokenEnv` (set or missing: a missing
 * variable keeps refreshes pending, never skipped); `generated-file`: the token
 * `pnpm cache:up` generated in `<stateDir>/cache/purge-token`; `none`: neither,
 * so a live publication is committed with no cache refresh (`not_required`)
 * even when the installation has a cache. Only the source is reported, never
 * the token.
 */
async function cachePurgeToken(cache: JsonObject, stateDir: string | undefined): Promise<'variable' | 'generated-file' | 'none'> {
  if (purgeTokenEnvOf(cache)) return 'variable';
  if (!stateDir) return 'none';
  const token = await readFile(path.join(stateDir, 'cache', 'purge-token'), 'utf8').then((t) => t.trim(), () => '');
  return token ? 'generated-file' : 'none';
}

/** `GET /api/sites/:id`. Reads the file and the local binding only. */
export async function siteView(entry: SiteEntry, state: ProjectState, env: Env, checks: SourceChecks) {
  const raw = entry.raw;
  const storage = isObject(raw.storage) ? raw.storage : {};
  const cache = isObject(raw.cache) ? raw.cache : {};
  const dir = path.dirname(state.snapshot.file);
  const resolvePath = (value: unknown): string | undefined => (typeof value === 'string' && value ? path.resolve(dir, value) : undefined);
  const site = entry.site;
  const resolved: Record<string, unknown> = {};
  const codeRoot = site?.codeRoot ?? resolvePath(isObject(raw.code) ? raw.code.root : undefined);
  const stateDir = site?.stateDir ?? resolvePath(raw.stateDir);
  if (codeRoot) resolved.codeRoot = codeRoot;
  if (stateDir) resolved.stateDir = stateDir;
  // Sources, their four separate states, identity and site-level diagnostics (src/admin/sources.ts).
  const { sources, identity, diagnostics } = await siteSources(raw, site, { registry: await registryOf(env), env, checks });
  const resolvedSources: Record<string, string> = {};
  for (const s of site?.sources ?? []) if (typeof s.settings.root === 'string') resolvedSources[s.id] = s.settings.root;
  if (Object.keys(resolvedSources).length) resolved.sources = resolvedSources;
  const view: JsonObject = {
    id: entry.id,
    raw,
    resolved,
    credentials: {
      accessKey: credentialRef(storage.accessKeyEnv, env),
      secretKey: credentialRef(storage.secretKeyEnv, env),
      purgeToken: credentialRef(purgeTokenEnvOf(cache), env),
    },
    previewToken: credentialRef(raw.previewTokenEnv, env),
    cachePurgeToken: await cachePurgeToken(cache, stateDir),
    // Resolved addresses (managed or explicit) — the same values serve, the CLI and the links use.
    addresses: site ? addressView(site) : null,
    binding: await localBinding(entry),
    boundFields: [...BOUND_FIELDS],
    restartHints: [
      'Live hosts, the preview host, listener ports and the preview token are read when `foliwake serve` starts.',
      'Live hosts, purge tokens and the cache address are written into the cache configuration by `pnpm cache:up`.',
      'Content and code folders and the repository are read by the next CLI command.',
    ],
    sources,
    identity,
    diagnostics,
  };
  if (entry.problem) view.problem = entry.problem;
  return view;
}
