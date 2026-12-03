// Managed site addresses in the admin API (src/sites/addresses.ts is the one
// resolver): the effective addresses of a site entry, the impact of changing
// the installation domains on every site, and the two routes
//
//   POST /api/addresses/preview  — resolve a candidate (defaults and/or one
//                                   site draft); nothing is written
//   PUT  /api/project/addresses  — save the installation domains; refused
//                                   (422 IMPACT_NOT_CONFIRMED) when any site's
//                                   addresses change and the request does not
//                                   carry `confirmImpact: true`
//
// Saving changes the configuration file only. DNS records, certificates,
// gateway (Caddy) configuration, cache contents and redirects of old names are
// never created, changed or purged here; the response says what the operator
// must apply and restart.
import { isDeepStrictEqual } from 'node:util';

import { type AddressDefaults, type ResolvedSiteAddresses, addressDefaultsProblems, exampleBranchUrl, parseAddressDefaults, remoteConfigExample, resolveSiteAddresses } from '../sites/addresses.js';
import { type JsonObject, isObject, validateCandidate } from './config-file.js';
import { readProjectSnapshot } from './project-snapshot.js';
import { ApiError } from './errors.js';
import { type RestartRequirement, type SaveResponse, type WriteContext, currentRaw, quote, requireRevision, validateOrThrow, write } from './writes.js';

/** The installation defaults of a parsed file, or null when absent or invalid (the loader reports the problem). */
export function safeDefaults(value: unknown): AddressDefaults | null {
  return value !== undefined && addressDefaultsProblems(value).length === 0 ? parseAddressDefaults(value) : null;
}

/** One site entry's resolved addresses, or null when its address keys are not valid (the loader reports why). */
export function resolveEntry(entry: unknown, defaults: AddressDefaults | null): ResolvedSiteAddresses | null {
  if (!isObject(entry) || typeof entry.id !== 'string') return null;
  try {
    const result = resolveSiteAddresses(entry as never, defaults);
    return result.ok ? result.addresses : null;
  } catch {
    return null;
  }
}

/** A site entry with its effective address keys (for restart decisions); the entry itself when it cannot be resolved. */
export function withEffectiveAddresses(entry: JsonObject, defaults: AddressDefaults | null): JsonObject {
  const a = resolveEntry(entry, defaults);
  return a ? { ...entry, liveHosts: a.liveHosts, previewBaseHost: a.previewBaseHost, liveUrl: a.liveUrl, previewUrl: a.previewUrl, branchHostDomain: a.branchHostDomain } : entry;
}

/** What the dashboard shows for a resolved site: the addresses, an example branch URL and a remote-dev example. */
export function addressView(site: { id: string; addresses: ResolvedSiteAddresses; previewTokenEnv?: string | null }) {
  return {
    ...site.addresses,
    branchUrlExample: exampleBranchUrl(site.addresses, site.id),
    remoteConfigExample: remoteConfigExample(site.addresses, site.previewTokenEnv ?? null, site.id),
  };
}

const COMPARED = ['liveHosts', 'previewBaseHost', 'liveUrl', 'previewUrl', 'branchHostDomain'] as const;

export interface SiteImpact {
  id: string;
  before: ResolvedSiteAddresses | null;
  after: ResolvedSiteAddresses | null;
  /** Address keys whose effective value changes. */
  changed: string[];
  /** Keys this site sets explicitly: they keep their value whatever the defaults are. */
  overrides: string[];
}

const OVERRIDE_KEYS = ['liveHosts', 'liveAliases', 'liveUrl', 'previewBaseHost', 'previewUrl', 'branchHostDomain'];

/** Every site of `before` resolved with the old and the new defaults (sites of `after` replace their entries by id). */
export function addressImpact(beforeRaw: JsonObject, afterRaw: JsonObject): SiteImpact[] {
  const oldDefaults = safeDefaults(beforeRaw.addresses);
  const newDefaults = safeDefaults(afterRaw.addresses);
  const beforeSites = Array.isArray(beforeRaw.sites) ? beforeRaw.sites : [];
  const afterSites = Array.isArray(afterRaw.sites) ? afterRaw.sites : [];
  const ids = [...new Set([...beforeSites, ...afterSites].flatMap((s) => (isObject(s) && typeof s.id === 'string' ? [s.id] : [])))];
  const find = (list: unknown[], id: string): JsonObject | null => (list.find((s) => isObject(s) && s.id === id) as JsonObject | undefined) ?? null;
  return ids.map((id) => {
    const b = find(beforeSites, id);
    const a = find(afterSites, id);
    const before = b ? resolveEntry(b, oldDefaults) : null;
    const after = a ? resolveEntry(a, newDefaults) : null;
    const changed = COMPARED.filter((key) => !isDeepStrictEqual(before?.[key] ?? null, after?.[key] ?? null));
    return { id, before, after, changed, overrides: OVERRIDE_KEYS.filter((k) => (a ?? b) && Object.hasOwn((a ?? b) as JsonObject, k)) };
  });
}

// Field of a top-level `addresses` problem.
function addressesField(problem: string): string | null {
  const quoted = /^"(addresses\.[A-Za-z]+)"/.exec(problem) ?? /^unknown key "(addresses\.[A-Za-z]+)"/.exec(problem);
  if (quoted?.[1]) return quoted[1];
  return /^"addresses"/.test(problem) ? 'addresses' : null;
}

// The candidate file: the current one with `addresses` replaced (null removes it) and/or one site entry replaced or added.
function candidate(current: JsonObject, body: JsonObject): JsonObject {
  const raw = structuredClone(current);
  if (Object.hasOwn(body, 'addresses')) {
    if (body.addresses === null) delete raw.addresses;
    else raw.addresses = structuredClone(body.addresses);
  }
  if (body.site !== undefined) {
    if (!isObject(body.site)) throw new ApiError(400, 'BAD_REQUEST', '"site" must be a site entry.');
    const sites = (raw.sites = Array.isArray(raw.sites) ? raw.sites : []) as unknown[];
    const id = typeof body.siteId === 'string' ? body.siteId : null;
    const index = id === null ? -1 : sites.findIndex((s) => isObject(s) && s.id === id);
    if (id !== null && index < 0) throw new ApiError(404, 'SITE_UNKNOWN', `There is no site "${id}" in this configuration.`);
    if (index >= 0) sites[index] = structuredClone(body.site);
    else sites.push(structuredClone(body.site));
  }
  return raw;
}

/** `POST /api/addresses/preview`: resolution and impact of a candidate; nothing is written. */
export async function previewAddresses(ctx: WriteContext, body: JsonObject) {
  const snapshot = await readProjectSnapshot(ctx.file);
  const current: JsonObject = snapshot.exists ? currentRaw(snapshot) : { version: 1, sites: [] };
  const raw = candidate(current, body);
  const sites = raw.sites as unknown[];
  const siteId = isObject(body.site) && typeof body.site.id === 'string' ? body.site.id : typeof body.siteId === 'string' ? body.siteId : null;
  const siteIndex = siteId === null ? null : sites.findIndex((s) => isObject(s) && s.id === siteId);
  const v = await validateCandidate({ raw, file: ctx.file, env: ctx.env, siteIndex, siteId });
  const fields = { ...v.fields };
  const problems: string[] = [];
  for (const p of v.problems) {
    const field = addressesField(p);
    if (field) fields[field] = fields[field] ? `${fields[field]}; ${p}` : p;
    else problems.push(p);
  }
  const defaults = safeDefaults(raw.addresses);
  const impact = addressImpact(current, raw);
  const site = siteId === null ? null : (impact.find((i) => i.id === siteId) ?? null);
  const own = site?.after && siteId ? { ...site.after, branchUrlExample: exampleBranchUrl(site.after, siteId), remoteConfigExample: remoteConfigExample(site.after, isObject(body.site) && typeof body.site.previewTokenEnv === 'string' ? body.site.previewTokenEnv : null, siteId) } : null;
  return { valid: v.valid, fields, problems, addresses: defaults, sites: impact, site: own };
}

/** Restart and apply steps after the installation domains changed (configuration only; nothing is provisioned). */
function applySteps(file: string, impact: SiteImpact[], defaults: AddressDefaults | null): { restart: RestartRequirement[]; nextSteps: string[] } {
  const changed = impact.filter((i) => i.changed.length > 0);
  const restart: RestartRequirement[] = [];
  if (changed.length === 0) return { restart, nextSteps: [] };
  restart.push({ action: 'Restart serve', reason: 'Live hosts, preview hosts and branch host domains are read when the live and preview listeners start.', command: `pnpm foliwake serve all --config ${quote(file)}` });
  if (changed.some((i) => i.changed.includes('liveHosts'))) {
    restart.push({ action: 'Re-run cache:up', reason: 'Live hosts changed; regenerate the cache configuration.', command: `pnpm cache:up -- --config ${quote(file)}` });
  }
  const hosts = changed.flatMap((i) => (i.after ? [...i.after.liveHosts, i.after.previewBaseHost] : []));
  const nextSteps = [
    `Not done by Foliwake: point DNS for ${hosts.join(', ')}${defaults ? ` (or wildcards *.${defaults.liveDomain} and *.${defaults.previewDomain})` : ''} at your gateway.`,
    'Not done by Foliwake: issue TLS certificates for those names (branch hosts need a wildcard for the preview domain) and regenerate the gateway (e.g. Caddy) configuration, then reload it.',
    'Old addresses are not redirected and cached content is not purged; keep or retire them deliberately.',
  ];
  return { restart, nextSteps };
}

/** `PUT /api/project/addresses`: save (or remove, with null) the installation domains. */
export async function updateAddresses(ctx: WriteContext, body: JsonObject): Promise<SaveResponse & { impact: SiteImpact[] }> {
  const snapshot = await readProjectSnapshot(ctx.file);
  if (!snapshot.exists) throw new ApiError(409, 'CONFIG_CONFLICT', 'The configuration file does not exist yet; add a site first.', { currentRevision: null });
  requireRevision(body, snapshot);
  if (!Object.hasOwn(body, 'addresses')) throw new ApiError(400, 'BAD_REQUEST', 'The request needs "addresses": the installation domains, or null to remove them.');
  const current = currentRaw(snapshot);
  const raw = candidate(current, { addresses: body.addresses });
  const problems = addressDefaultsProblems(raw.addresses);
  if (problems.length) {
    const fields: Record<string, string> = {};
    for (const p of problems) fields[addressesField(p) ?? 'addresses'] = p;
    throw new ApiError(422, 'CONFIG_INVALID', problems[0] ?? 'Invalid addresses.', { fields, problems });
  }
  const impact = addressImpact(current, raw);
  const affected = impact.filter((i) => i.changed.length > 0);
  if (affected.length > 0 && body.confirmImpact !== true) {
    throw new ApiError(422, 'IMPACT_NOT_CONFIRMED', `Changing the hosting domains changes the addresses of ${affected.map((i) => i.id).join(', ')}. Review the impact and confirm to save.`, { impact });
  }
  await validateOrThrow(ctx, raw, null, null);
  const revision = await write(ctx, snapshot, raw);
  const steps = applySteps(ctx.file, impact, safeDefaults(raw.addresses));
  return { revision, ...steps, affectedSites: affected.map((i) => i.id), impact };
}
