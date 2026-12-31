// Project configuration: one local JSON file binds each site
// to its frontend repository, content directory, bucket, state and hosts.
// The whole registry is validated before any command writes or listens.
// Each resolved site has what the publisher, branch manager and CLI need.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { type Env, setting } from '@foliwake/release-formats/brand';
import { contentProblems } from './content-config.js';
import { branchNameProblem, siteBranchHostSiteProblem } from '@foliwake/release-formats/branches';
import { classifyBranchDomainHost } from '@foliwake/origin/hosts';
import { type ResolvedSiteAddresses, addressDefaultsProblems, parseAddressDefaults, resolveSiteAddresses } from './addresses.js';
import { provisioningProblems } from './provisioning.js';
import { baseUrlProblem, previewUrlProblem } from './urls.js';
import { sitemapSettingProblems } from '../publish/indexes.js';
import { codeReleaseProblems } from './code-release.js';
import { mediaSettingProblems } from '../media/resize.js';
import { fileCeilingsOf, installationFileProblems } from './file-limits.js';
import { fileSettingProblems } from './file-settings.js';
import { siteCredentialProblems } from './credential-env.js';
import { normalizeEndpoint, storageProblems, storageTarget } from './storage-config.js';
import { SiteHasNoStorageError, storageOptional, withLocalProjectDefaults } from './local-project.js';
import { CLOUDFLARE_PLAN_NAMES, cacheProblems } from './cache-providers.js';
import { operationDetailProblems } from '../operations/detail-removal/retention.js';
import { snapshotSettingProblems } from '../sources/snapshot-retention.js';
import { draftPicturesDirProblems, draftPlaceProblems } from './draft-pictures-dir.js';
import { realPlace } from './real-place.js';
import { withoutRetiredSources } from './retired-sources.js';

export type { RawCacheProvider } from './cache-providers.js';

import {
  type EffectiveSiteConfig,
  type RawSiteConfig,
  type ProjectConfig,
  type RawProjectConfig,
  type Site,
  type TopLevel,
  type CredentialedSite,
  ConfigError,
  ENV_NAME,
  HOST,
  ORG_ID,
  SITE_ID,
  refuseEmptySite,
} from './config-types.js';
import { publicSitePortOf, resolveFrom, siteRuntime } from './config-resolve.js';
import { collectionsSettingProblems as collectionsProblems } from './collections-setting.js';

export {
  type CredentialedSite,
  type ProjectConfig,
  type RawProjectConfig,
  type RawSiteConfig,
  type RawSiteStorage,
  type RawSourceConfig,
  type Site,
  type SiteStoreConfig,
  CONFIG_FILE_NAME,
  ConfigError,
  ENV_NAME,
  SITE_ID,
} from './config-types.js';

// Endpoint normalisation and the storage target: src/sites/storage-config.ts (S3 or a local folder).
export { normalizeEndpoint, storageTarget };

// A host belongs to a preview base host when it is the base itself or a
// single label below it (a branch label).
export function isUnderHost(host: string, base: string): boolean {
  return host === base || host.endsWith(`.${base}`);
}

type JsonObject = Record<string, unknown>;
const isObject = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v);

const CODE_KEYS = ['root', 'repository', 'defaultBranch', 'deployBranch', 'buildPrefix'];
/** One ref component and "/", as the branch-preview forced command takes FOLIWAKE_DEPLOY_BUILD_PREFIX. */
const BUILD_PREFIX = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\/$/;

/** The branches a commit CI names may come from (src/core/code/fetch-revision.ts). */
function releaseBranchProblems(code: JsonObject, where: string): string[] {
  const problems: string[] = [];
  const { deployBranch, buildPrefix } = code;
  if (deployBranch !== undefined && (typeof deployBranch !== 'string' || branchNameProblem(deployBranch))) {
    problems.push(`${where}: "code.deployBranch" must be a branch name`);
  }
  const prefixOk = typeof buildPrefix === 'string' && BUILD_PREFIX.test(buildPrefix) && buildPrefix.length <= 32;
  if (buildPrefix !== undefined && !(prefixOk && !buildPrefix.endsWith('.lock/'))) {
    problems.push(`${where}: "code.buildPrefix" must be one ref component and "/", such as "builds/"`);
  }
  return problems;
}

/** The keys a site entry may have (besides the retired `contentRoot`, which gets its own fix). */
const SITE_KEYS = [
  'id',
  'org',
  'code',
  'sources',
  'storage',
  'stateDir',
  'liveHosts',
  'liveAliases',
  'previewBaseHost',
  'previewTokenEnv',
  'cache',
  'previewUrl',
  'liveUrl',
  'branchHostDomain',
  'sitemap',
  'media',
  'codeRelease',
  'files',
  'data',
  'collections',
  'draftPicturesDir',
  'snapshots',
  'operationDetails',
];

// A key the site entry may not have (the retired `contentRoot` gets its own fix elsewhere).
function unknownKeyProblems(site: JsonObject, where: string): string[] {
  const unknown = Object.keys(site).filter((key) => !SITE_KEYS.includes(key) && key !== 'contentRoot');
  return unknown.map((key) => `${where}: unknown key "${key}"`);
}

// The problems of a site entry's plain settings: `media`, `codeRelease` and `files` (or its alias `data`), the
// sizes of `files` under the installation's ceilings (its own top-level `files`).
function settingProblems(site: JsonObject, installation: JsonObject): string[] {
  const media = mediaSettingProblems(site.media);
  const files = fileSettingProblems(site, fileCeilingsOf(installation.files));
  const drafts = draftPicturesDirProblems(site.draftPicturesDir);
  const code = codeReleaseProblems(site.codeRelease);
  const plain = [...media, ...code, ...files, ...collectionsProblems(site.collections), ...drafts];
  return [...plain, ...snapshotSettingProblems(site.snapshots), ...operationDetailProblems(site.operationDetails)];
}


/** The keys of the file besides the sites' own: the installation's settings. */
const TOP_LEVEL_KEYS = ['version', 'sites', 'listeners', 'cache', 'addresses', 'provisioning', 'files'];

// Unknown top-level keys, and the installation's ceilings of file sizes (its top-level `files`).
function topLevelProblems(raw: JsonObject): string[] {
  const unknown = Object.keys(raw).filter((key) => !TOP_LEVEL_KEYS.includes(key));
  return [...unknown.map((key) => `unknown top-level key "${key}"`), ...installationFileProblems(raw.files)];
}

// Collects every problem of the parsed file into `problems`. True when there
// is none: the file then has the RawProjectConfig shape (the checks below
// are that proof; see RawSiteStorage for the two fields they do not pin down).
function validateShape(raw: unknown, dir: string, problems: string[], resolved: ResolvedSiteAddresses[] = [], allowNoSites = false, localProjects = false): raw is RawProjectConfig {
  if (!isObject(raw)) {
    problems.push('the file must contain a JSON object');
    return false;
  }
  problems.push(...topLevelProblems(raw));
  problems.push(...provisioningProblems(raw.provisioning, raw.addresses !== undefined)); // sites.create's template (src/sites/provisioning.ts)
  const addressProblems = addressDefaultsProblems(raw.addresses);
  problems.push(...addressProblems);
  // Without valid defaults nothing is derived (a broken `addresses` block is reported above).
  const defaults = addressProblems.length === 0 ? parseAddressDefaults(raw.addresses) : null;
  const managed = raw.addresses !== undefined;
  if (raw.version !== 1) problems.push(`"version" must be 1 (found ${JSON.stringify(raw.version)})`);
  if (raw.listeners !== undefined) {
    if (!isObject(raw.listeners)) problems.push('"listeners" must be an object');
    else for (const key of ['livePort', 'previewPort']) {
      const v = raw.listeners[key];
      if (v !== undefined && (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 65535)) problems.push(`listeners.${key} must be a port number`);
    }
  }
  if (raw.cache !== undefined && (!isObject(raw.cache) || typeof raw.cache.url !== 'string')) problems.push('"cache" must be {"url": "http://…"}');
  if (!Array.isArray(raw.sites) || (raw.sites.length === 0 && !allowNoSites && raw.provisioning === undefined)) {
    problems.push('"sites" must be a non-empty list (empty only with "provisioning": the server creates its sites)');
    return false;
  }
  raw.sites.forEach((site: unknown, i) => {
    const where = `sites[${i}]${isObject(site) && typeof site.id === 'string' ? ` (${site.id})` : ''}`;
    if (!isObject(site)) return problems.push(`${where} must be an object`);
    const before = problems.length;
    problems.push(...unknownKeyProblems(site, where));
    if (typeof site.id !== 'string' || !SITE_ID.test(site.id)) problems.push(`${where}: "id" must match ${SITE_ID}`);
    if (site.org !== undefined && (typeof site.org !== 'string' || !ORG_ID.test(site.org))) problems.push(`${where}: "org" must match ${ORG_ID}`);
    const code = site.code;
    if (!isObject(code) || typeof code.root !== 'string' || !code.root) problems.push(`${where}: "code.root" is required`);
    else {
      for (const key of Object.keys(code)) if (!CODE_KEYS.includes(key)) problems.push(`${where}: unknown key "code.${key}"`);
      if (code.repository !== undefined && code.repository !== null && (typeof code.repository !== 'string' || !code.repository)) problems.push(`${where}: "code.repository" must be a repository URL or null (local-only)`);
      if (code.defaultBranch !== undefined && (typeof code.defaultBranch !== 'string' || !code.defaultBranch)) problems.push(`${where}: "code.defaultBranch" must be a branch name`);
      problems.push(...releaseBranchProblems(code, where));
    }
    problems.push(...contentProblems(site, where, dir));
    if (typeof site.stateDir !== 'string' || !site.stateDir) problems.push(`${where}: "stateDir" is required`);
    const storage = site.storage;
    if (isObject(storage)) problems.push(...storageProblems(storage, where));
    else if (storage !== undefined || !storageOptional(raw, localProjects)) problems.push(`${where}: "storage" is required`);
    // With installation `addresses`, an absent liveHosts / previewBaseHost is managed (derived below).
    if (!managed || site.liveHosts !== undefined) {
      if (!Array.isArray(site.liveHosts) || site.liveHosts.length === 0) problems.push(`${where}: "liveHosts" must be a non-empty list of host names`);
      else for (const host of site.liveHosts) if (typeof host !== 'string' || !HOST.test(host)) problems.push(`${where}: invalid live host ${JSON.stringify(host)} (lowercase, no port)`);
    }
    if ((!managed || site.previewBaseHost !== undefined) && (typeof site.previewBaseHost !== 'string' || !HOST.test(site.previewBaseHost))) problems.push(`${where}: "previewBaseHost" must be a lowercase host name`);
    if (site.branchHostDomain !== undefined && !(managed && site.branchHostDomain === null)) {
      if (typeof site.branchHostDomain !== 'string' || !HOST.test(site.branchHostDomain)) problems.push(`${where}: "branchHostDomain" must be a lowercase host name (e.g. example.com)${managed ? ', or null to turn branch hosts off' : ''}`);
      const problem = siteBranchHostSiteProblem(site.id);
      if (problem) problems.push(`${where}: "branchHostDomain": ${problem}`);
    }
    for (const key of ['previewUrl', 'liveUrl'] as const) {
      const problem = site[key] === undefined ? null : baseUrlProblem(site[key], key);
      if (problem) problems.push(`${where}: ${problem}`);
    }
    for (const problem of sitemapSettingProblems(site.sitemap)) problems.push(`${where}: ${problem}`);
    for (const problem of settingProblems(site, raw)) problems.push(`${where}: ${problem}`);
    if (site.previewTokenEnv !== undefined && (typeof site.previewTokenEnv !== 'string' || !ENV_NAME.test(site.previewTokenEnv))) problems.push(`${where}: "previewTokenEnv" must be an environment variable name`);
    // String(): RegExp.prototype.test converts its argument the same way.
    if (isObject(site.cache) && site.cache.provider !== undefined && (site.cache.provider !== 'cloudflare' || !ENV_NAME.test(String(site.cache.zoneIdEnv ?? '')) || !ENV_NAME.test(String(site.cache.purgeTokenEnv ?? '')))) problems.push(`${where}: "cache.provider" must be "cloudflare", with "zoneIdEnv" and "purgeTokenEnv" naming environment variables`);
    if (isObject(site.cache)) problems.push(...cacheProblems(site.cache, where)); // unknown keys, `providers`
    if (isObject(site.cache) && site.cache.plan !== undefined && !CLOUDFLARE_PLAN_NAMES.includes(String(site.cache.plan))) problems.push(`${where}: "cache.plan" must be one of ${CLOUDFLARE_PLAN_NAMES.join(', ')}`);
    if (site.cache !== undefined && (!isObject(site.cache) || (site.cache.purgeTokenEnv !== undefined && !ENV_NAME.test(String(site.cache.purgeTokenEnv ?? ''))))) problems.push(`${where}: "cache" must be {"purgeTokenEnv": "NAME"}`);
    problems.push(...siteCredentialProblems(site, where)); // credential variable names (credential-env.ts)
    // The effective addresses (managed or explicit), once this entry's own keys are well-formed.
    if (problems.length === before && addressProblems.length === 0) {
      const result = resolveSiteAddresses(site as unknown as RawSiteConfig, defaults);
      if (result.ok) resolved[i] = result.addresses;
      else for (const problem of result.problems) problems.push(`${where}: ${problem}`);
    }
    return undefined;
  });
  return problems.length === 0;
}

// The file's sites with their effective addresses (managed values filled in). The file itself is never rewritten.
function effectiveSites(raw: RawProjectConfig, resolved: readonly ResolvedSiteAddresses[]): EffectiveSiteConfig[] {
  return raw.sites.map((site, i) => {
    const a = resolved[i] as ResolvedSiteAddresses;
    const { branchHostDomain: _explicit, ...rest } = site;
    return {
      ...rest,
      liveHosts: a.liveHosts,
      previewBaseHost: a.previewBaseHost,
      ...(a.liveUrl !== null ? { liveUrl: a.liveUrl } : {}),
      ...(a.previewUrl !== null ? { previewUrl: a.previewUrl } : {}),
      ...(a.branchHostDomain !== null ? { branchHostDomain: a.branchHostDomain } : {}),
    };
  });
}

async function validateRegistry(raw: { sites: EffectiveSiteConfig[] }, dir: string, problems: string[]): Promise<void> {
  const ids = new Map<string, boolean>();
  const targets = new Map<string, string>();
  const states = new Map<string, string>();
  const liveHosts = new Map<string, string>();
  const previewBases: Array<[string, string]> = [];
  for (const site of raw.sites) {
    if (ids.has(site.id)) problems.push(`site id "${site.id}" is used twice`);
    ids.set(site.id, true);
    const target = site.storage ? storageTarget(site.storage) : null;
    if (target !== null && targets.has(target)) problems.push(`sites "${targets.get(target)}" and "${site.id}" use the same storage target ${target}; every site needs its own bucket`);
    if (target !== null) targets.set(target, site.id);
    const state = await realPlace(resolveFrom(dir, site.stateDir));
    if (states.has(state)) problems.push(`sites "${states.get(state)}" and "${site.id}" use the same stateDir ${state}`);
    states.set(state, site.id);
    for (const host of site.liveHosts) {
      if (liveHosts.has(host)) problems.push(`live host ${host} is assigned to both "${liveHosts.get(host)}" and "${site.id}"`);
      liveHosts.set(host, site.id);
    }
    previewBases.push([site.previewBaseHost, site.id]);
  }
  for (const [base, id] of previewBases) {
    for (const [other, otherId] of previewBases) {
      if (id !== otherId && isUnderHost(base, other)) problems.push(`preview host ${base} ("${id}") overlaps preview host ${other} ("${otherId}")`);
    }
    for (const [host, hostId] of liveHosts) {
      if (isUnderHost(host, base)) problems.push(`live host ${host} ("${hostId}") falls under preview host ${base} ("${id}")`);
    }
  }
  // Branch host domains: never at or under a preview base host (that listener
  // routes its own labels there), and no configured host may have the form
  // of a branch host `<a>--<b>.<domain>` (it would be shadowed or ambiguous).
  const domains = [...new Set(raw.sites.map((site) => site.branchHostDomain).filter((d): d is string => typeof d === 'string'))];
  for (const site of raw.sites) {
    if (site.branchHostDomain === undefined) continue;
    for (const [base, id] of previewBases) {
      if (isUnderHost(site.branchHostDomain, base)) problems.push(`branch host domain ${site.branchHostDomain} ("${site.id}") falls under preview host ${base} ("${id}")`);
    }
  }
  for (const [host, id] of [...liveHosts, ...previewBases]) {
    const routed = classifyBranchDomainHost(host, domains);
    if (routed) problems.push(`host ${host} ("${id}") has the form of a branch host <branch>--<site>.${routed.domain}; choose another host name`);
  }
  for (const site of raw.sites) {
    if (site.previewUrl === undefined || baseUrlProblem(site.previewUrl, 'previewUrl') !== null) continue;
    let hostname: string;
    try {
      hostname = new URL(site.previewUrl).hostname;
    } catch {
      continue;
    }
    if (classifyBranchDomainHost(hostname, domains)) problems.push(`site "${site.id}": previewUrl ${site.previewUrl} is a branch preview host: it renders the code a branch selects. Use the plain preview host ${site.previewBaseHost}.`);
  }
  // The author preview address never resolves to branch-selected code (an author-review rule):
  // the origin's own preview routing over every site's preview base host (src/origin/hosts.ts).
  const bases = previewBases.map(([base]) => base);
  for (const site of raw.sites) {
    if (site.previewUrl === undefined || baseUrlProblem(site.previewUrl, 'previewUrl') !== null) continue; // shape problems are reported by validateShape()
    const problem = previewUrlProblem(site.previewUrl, 'previewUrl', { ownBase: site.previewBaseHost, bases });
    if (problem) problems.push(`site "${site.id}": ${problem}`);
  }
}

// Loads and validates a project configuration. Relative paths resolve against
// the file's directory, never the current working directory.
export async function loadProjectConfig({ file, env = process.env }: { file: string; env?: Env }): Promise<ProjectConfig> {
  const absolute = path.resolve(file);
  let text: string;
  try {
    text = await readFile(absolute, 'utf8');
  } catch (error) {
    const failure = error as NodeJS.ErrnoException; // fs/promises rejects with a system error
    throw new ConfigError(absolute, [`cannot read the file (${failure.code ?? failure.message})`]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(absolute, [`invalid JSON: ${(error as SyntaxError).message}`]); // JSON.parse throws SyntaxError only
  }
  if (!isObject(raw) || raw.siteStore === undefined) return parseProjectConfig({ raw, file: absolute, env });
  // A server whose sites are in its database: the same rules over the file's settings and the stored entries.
  const stored = await (await import('./stored-project.js')).withStoredSites(raw, absolute);
  if ('problems' in stored) throw new ConfigError(absolute, stored.problems);
  const project = await parseProjectConfig({ raw: stored.raw, file: absolute, env, allowNoSites: true });
  return { ...project, siteStore: stored.siteStore && { ...stored.siteStore, fileRevision: (await import('./server-file.js')).fileRevisionOf(Buffer.from(text, 'utf8')) }, sitesRevision: stored.sitesRevision };
}

// Validates and resolves already parsed file content as if it were `file`
// (relative paths against its directory). Used by loadProjectConfig() and by
// the admin API to check a candidate before writing it.
// `localProjects`: entries without storage are local projects (src/sites/local-project.ts); never for stored sites.
export async function parseProjectConfig({ raw: parsed, file, env = process.env, allowNoSites = false, localProjects = !allowNoSites }: { raw: unknown; file: string; env?: Env; allowNoSites?: boolean; localProjects?: boolean }): Promise<ProjectConfig> {
  const absolute = path.resolve(file);
  const raw = withLocalProjectDefaults(parsed, localProjects); // a local project entry's id, state and hosts
  const problems: string[] = [];
  const dir = path.dirname(absolute);
  // Plugin packages are never imported here: delivery (serve, rollback) must
  // work when a plugin is broken or uninstalled. Commands that use plugins
  // resolve sources against the registry (src/sources/config.ts).
  const resolved: ResolvedSiteAddresses[] = [];
  if (!validateShape(raw, dir, problems, resolved, allowNoSites, localProjects)) throw new ConfigError(absolute, problems);
  const sitesOf = effectiveSites(raw, resolved);
  await validateRegistry({ sites: sitesOf }, dir, problems);
  const sitePort = publicSitePortOf(env, problems);
  if (problems.length) throw new ConfigError(absolute, problems);
  const top: TopLevel = {
    file: absolute,
    livePort: raw.listeners?.livePort ?? Number(setting('ORIGIN_PORT', env) ?? 8080),
    previewPort: raw.listeners?.previewPort ?? Number(setting('PREVIEW_PORT', env) ?? 8081),
    cacheUrl: raw.cache?.url ?? setting('CACHE_URL', env) ?? 'http://127.0.0.1:8090',
    previewBaseHosts: sitesOf.map((site) => site.previewBaseHost),
    sitePort,
    fileCeilings: fileCeilingsOf(raw.files),
  };
  const written = sitesOf.map((site, i) => siteRuntime({ site, addresses: resolved[i] as ResolvedSiteAddresses, dir, env, top }));
  const sites = new Map((await Promise.all(written.map(withoutRetiredSources))).map((site) => [site.id, site]));
  const draftProblems = await draftPlaceProblems(sites.values(), allowNoSites); // only a database may have no sites yet
  if (draftProblems.length) throw new ConfigError(absolute, draftProblems);
  return { file: absolute, dir, version: 1, livePort: top.livePort, previewPort: top.previewPort, cacheUrl: top.cacheUrl, addresses: parseAddressDefaults(raw.addresses), sites, siteStore: null, sitesRevision: null };
}

// Chooses the site for a command that uses its storage. With several sites, `site` is required.
export function selectSite(project: ProjectConfig, siteId?: string | null): CredentialedSite {
  const site = chooseSite(project, siteId);
  assertCredentials(project, site);
  return site;
}

// Chooses the site for a command that renders on this computer only (`dev`): a local project is fine.
export function chooseSite(project: ProjectConfig, siteId?: string | null): Site {
  refuseEmptySite(siteId);
  let site: Site | undefined;
  if (siteId) {
    site = project.sites.get(siteId);
    if (!site) throw new ConfigError(project.file, [`unknown site "${siteId}"; configured: ${[...project.sites.keys()].join(', ')}`]);
  } else if (project.sites.size === 1) site = [...project.sites.values()][0];
  else throw new ConfigError(project.file, [`${project.sites.size} sites are configured; choose one with --site (${[...project.sites.keys()].join(', ')})`]);
  return site;
}

// Refuses a site whose configured credential variables are not set.
// A credential is null only when its variable is configured and not set, and
// then it is listed in missingCredentials (siteRuntime), so an empty list
// proves both credentials are strings.
export function assertCredentials(project: Pick<ProjectConfig, 'file'>, site: Site): asserts site is CredentialedSite {
  if (site.store === null) throw new SiteHasNoStorageError(site.id);
  if (!site.missingCredentials?.length) return;
  throw new ConfigError(project.file, [
    `site "${site.id}": storage credential variable(s) ${site.missingCredentials.join(', ')} not set; ` +
      'set them in the environment (other keys are never used in their place)',
  ]);
}
