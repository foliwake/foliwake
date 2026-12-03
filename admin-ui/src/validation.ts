// Browser-side pre-checks mirroring the existing configuration rules
// (src/sites/config.ts: ENV_NAME, HOST, BUCKET). They only spare a round
// trip; `POST /api/config/validate` and the save are authoritative
// (whole-registry duplicates, overlaps, plugin `validateConfig`). Site IDs are
// not checked here: the setup page uses the served rules (GET /api/site-id-rules).
import type { PluginDescriptor, RawSiteConfig, RawSourceConfig } from './api/types';
import { validateValue, type FieldErrors } from './forms/schema';

/** src/sources/config.ts SOURCE_ID. */
export const SOURCE_ID = /^[a-z][a-z0-9-]{0,39}$/;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
export const HOST = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
export const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export const ENV_HELP = 'Use an environment-variable name such as MY_SITE_TOKEN — never the secret value itself.';

export function envError(value: string | undefined, required = false): string | undefined {
  if (!value) return required ? 'Enter the environment-variable name.' : undefined;
  return ENV_NAME.test(value) ? undefined : ENV_HELP;
}

export function urlError(value: string, label: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? undefined : `${label} must start with http:// or https://.`;
  } catch {
    return `${label} must be a full URL.`;
  }
}

/**
 * A public base address (`previewUrl` / `liveUrl`; src/sites/urls.ts
 * baseUrlProblem): http(s), a host, no
 * credentials, path prefix, query or fragment.
 */
export function baseUrlError(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  const must = `${label} must be an http:// or https:// address with a host only`;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(value);
  if (!scheme || !['http', 'https'].includes((scheme[1] ?? '').toLowerCase()) || /\s/.test(value)) return `${must}, such as https://preview.example.com.`;
  const rest = value.slice(scheme[0].length);
  const authority = rest.split(/[/?#\\]/, 1)[0] ?? '';
  if (authority.includes('@')) return `${must}: credentials are never allowed in an address.`;
  if (value.includes('?') || value.includes('#')) return `${must}: no query or fragment.`;
  const path = rest.slice(authority.length);
  if (path !== '' && path !== '/') return `${must}: a path prefix is not supported.`;
  try {
    if (!new URL(value).hostname) return `${must}.`;
  } catch {
    return `${must}.`;
  }
  return undefined;
}

// A page path of `owns`, with an optional trailing `/` (the engine's PATH_PATTERN segments).
const OWNS_PATH = /^(\/[a-z0-9]+(?:[-_][a-z0-9]+)*)+\/?$/;

/** One `owns` entry (src/sources/config.ts parseOwnership): `/help` prefix, `=/about` exact path, `/` whole site. */
export function ownsEntryError(value: string): string | undefined {
  const path = value.startsWith('=') ? value.slice(1) : value;
  if (path === '/') return undefined;
  if (OWNS_PATH.test(path)) return undefined;
  return `“${value}” is not a page path such as /help, =/about or / (lowercase letters and digits, joined by single - or _).`;
}

/** Errors of an `owns` list (Q2: a list). */
export function ownsError(list: string[]): string | undefined {
  if (list.length === 0) return 'Enter at least one owned path, such as /help, =/ or /.';
  for (const entry of list) {
    const problem = ownsEntryError(entry);
    if (problem) return problem;
  }
  return undefined;
}

/** Lines / commas → trimmed non-empty entries. */
export function parseList(text: string): string[] {
  return text
    .split(/[\n,]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

export function parseHosts(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * `managed`: the file has installation `addresses` (src/sites/addresses.ts), so
 * an absent liveHosts / previewBaseHost is derived by the server, not missing.
 */
export function siteFieldErrors(raw: RawSiteConfig, scope: 'all' | 'frontend' | 'storage' | 'addresses' | 'media', managed = false): FieldErrors {
  const errors: FieldErrors = {};
  const want = (s: typeof scope) => scope === 'all' || scope === s;
  if (want('frontend')) {
    if (!raw.code.root) errors['code.root'] = 'Enter the code folder on the Foliwake server.';
    if (raw.code.repository !== null && raw.code.repository !== undefined && raw.code.repository.trim() === '') errors['code.repository'] = 'Enter the repository identity or choose local-only.';
    if (raw.code.defaultBranch !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(raw.code.defaultBranch)) errors['code.defaultBranch'] = 'Enter a branch name such as main.';
  }
  if (want('storage')) {
    const endpointProblem = raw.storage.endpoint ? urlError(raw.storage.endpoint, 'Endpoint') : 'Enter the S3-compatible endpoint.';
    if (endpointProblem) errors['storage.endpoint'] = endpointProblem;
    if (!BUCKET.test(raw.storage.bucket)) errors['storage.bucket'] = 'Use 3–63 lowercase letters, digits, dots and hyphens.';
    const access = envError(raw.storage.accessKeyEnv);
    if (access) errors['storage.accessKeyEnv'] = access;
    const secret = envError(raw.storage.secretKeyEnv);
    if (secret) errors['storage.secretKeyEnv'] = secret;
    if (!raw.stateDir) errors.stateDir = 'Enter the state folder on the Foliwake server.';
  }
  if (want('addresses')) {
    const liveHosts = raw.liveHosts ?? [];
    if (liveHosts.length === 0 && !(managed && raw.liveHosts === undefined)) errors.liveHosts = 'Enter at least one live host.';
    const bad = liveHosts.find((h) => !HOST.test(h));
    if (bad) errors.liveHosts = `“${bad}” is not a valid hostname (no scheme or port).`;
    const badAlias = (raw.liveAliases ?? []).find((h) => !HOST.test(h));
    if (badAlias) errors.liveAliases = `“${badAlias}” is not a valid hostname (no scheme or port).`;
    if (raw.previewBaseHost === undefined && managed) {
      /* managed preview host */
    } else if (!HOST.test(raw.previewBaseHost ?? '')) errors.previewBaseHost = 'Enter a hostname without scheme or port.';
    else if (liveHosts.includes(raw.previewBaseHost ?? '')) errors.previewBaseHost = 'The preview host must differ from the live hosts.';
    if (typeof raw.branchHostDomain === 'string' && !HOST.test(raw.branchHostDomain)) errors.branchHostDomain = 'Enter a host name without scheme or port, e.g. preview.example.com.';
    const token = envError(raw.previewTokenEnv);
    if (token) errors.previewTokenEnv = token;
    const purge = envError(raw.cache?.purgeTokenEnv);
    if (purge) errors['cache.purgeTokenEnv'] = purge;
    const previewUrl = baseUrlError(raw.previewUrl, 'The public preview address');
    if (previewUrl) errors.previewUrl = previewUrl;
    const liveUrl = baseUrlError(raw.liveUrl, 'The public live address');
    if (liveUrl) errors.liveUrl = liveUrl;
  }
  if (want('media') && raw.media?.resize === 'cdn') {
    const cdnBase = raw.media.cdnBase ? baseUrlError(raw.media.cdnBase, 'The media address') : 'Enter the media address the CDN serves, such as https://media.example.com.';
    if (cdnBase) errors['media.cdnBase'] = cdnBase;
    else if (!/^https:/i.test(raw.media.cdnBase ?? '')) errors['media.cdnBase'] = 'The media address must start with https://.';
  }
  return errors;
}

/** Errors of one source, with paths `sources.<id>.…`. */
export function sourceFieldErrors(source: RawSourceConfig, plugin: PluginDescriptor | undefined, otherIds: string[]): FieldErrors {
  const base = `sources.${source.id || '(new)'}`;
  const errors: FieldErrors = {};
  if (!SOURCE_ID.test(source.id)) errors[`${base}.id`] = 'Use 1–40 lowercase letters, digits and hyphens, starting with a letter.';
  else if (otherIds.includes(source.id)) errors[`${base}.id`] = 'Another source of this site already uses this ID.';
  const owns = ownsError(source.owns);
  if (owns) errors[`${base}.owns`] = owns;
  if (!plugin) return errors;
  Object.assign(errors, validateValue(plugin.configSchema, source.settings ?? {}, `${base}.settings`));
  for (const field of plugin.credentialSchema) {
    const problem = envError(source.credentials?.[field.name], field.required);
    if (problem) errors[`${base}.credentials.${field.name}`] = problem;
  }
  return errors;
}
