// The input rules of setup drafts (drafts.ts): the site keys a draft may hold, credential fields as
// environment-variable names only, no URL with user information, and the setup stages' fields.

import { ENV_NAME } from '../sites/config.js';
import { type JsonObject, isObject } from './config-file.js';
import { ApiError } from './errors.js';
import { DRAFT_STAGES, type DraftStage } from './drafts-record.js';

const MAX_SITE_BYTES = 256 * 1024;
const MAX_NAME = 200;
/** The site keys of the file (src/sites/config.ts validateShape); a draft holds nothing else. */
const SITE_KEYS = [
  'id',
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
];
/** Field prefixes of each setup stage (for stage validation and check errors). */
export const STAGE_FIELDS: Record<Exclude<DraftStage, 'preview'>, string[]> = {
  website: [
    'id',
    'liveHosts',
    'liveAliases',
    'previewBaseHost',
    'branchHostDomain',
    'previewUrl',
    'liveUrl',
    'previewTokenEnv',
  ],
  content: ['sources'],
  frontend: ['code'],
  hosting: ['storage', 'stateDir', 'cache'],
};

const URL_WITH_USERINFO = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*@/i;
const REFERENCE_MESSAGE =
  'Enter the NAME of an environment variable (capital letters, digits and _), never a secret value. Nothing was saved.';

/**
 * Checks a requested draft site: only site keys, credential fields that are
 * environment-variable names (empty ones are dropped), no `operator`, no URL
 * with user information. Messages never repeat the refused value.
 */
export function sanitizeDraftSite(input: unknown): JsonObject {
  if (input === undefined) return {};
  if (!isObject(input)) throw new ApiError(400, 'BAD_REQUEST', '"site" must be a site entry (an object).');
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_SITE_BYTES)
    throw new ApiError(413, 'DRAFT_TOO_LARGE', 'The draft is too large.');
  const site = structuredClone(input);
  const fields: Record<string, string> = {};
  for (const key of Object.keys(site)) if (!SITE_KEYS.includes(key)) fields[key] = `"${key}" is not a site setting.`;
  const reference = (owner: JsonObject, key: string, field: string) => {
    const value = owner[key];
    if (value === undefined || value === null) return;
    if (value === '') {
      delete owner[key];
      return;
    }
    if (typeof value !== 'string' || !ENV_NAME.test(value)) fields[field] = REFERENCE_MESSAGE;
  };
  if (isObject(site.storage)) {
    reference(site.storage, 'accessKeyEnv', 'storage.accessKeyEnv');
    reference(site.storage, 'secretKeyEnv', 'storage.secretKeyEnv');
  }
  reference(site, 'previewTokenEnv', 'previewTokenEnv');
  if (isObject(site.cache)) reference(site.cache, 'purgeTokenEnv', 'cache.purgeTokenEnv');
  if (site.sources !== undefined) {
    if (!Array.isArray(site.sources)) fields.sources = '"sources" must be a list.';
    else
      for (const [i, source] of site.sources.entries()) {
        if (!isObject(source)) {
          fields[`sources[${i}]`] = 'A source must be an object.';
          continue;
        }
        const label = typeof source.id === 'string' && source.id ? source.id : String(i);
        if (Object.hasOwn(source, 'operator'))
          fields[`sources.${label}.operator`] = 'Operator-only source settings cannot be set through the dashboard.';
        if (source.credentials !== undefined) {
          if (!isObject(source.credentials))
            fields[`sources.${label}.credentials`] = 'Credentials must map each field to an environment-variable name.';
          else
            for (const name of Object.keys(source.credentials))
              reference(source.credentials, name, `sources.${label}.credentials.${name}`);
        }
      }
  }
  // Credentials never travel inside an address (e.g. https://user:secret@host).
  const walk = (value: unknown, at: string): void => {
    if (typeof value === 'string') {
      if (URL_WITH_USERINFO.test(value))
        fields[at || 'site'] =
          'Addresses must not contain a user name or password; use a credential variable name instead. Nothing was saved.';
    } else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${at}[${i}]`));
    else if (isObject(value)) for (const [k, v] of Object.entries(value)) walk(v, at ? `${at}.${k}` : k);
  };
  walk(site, '');
  if (Object.keys(fields).length)
    throw new ApiError(422, 'DRAFT_INVALID', Object.values(fields)[0] ?? 'The draft is not valid.', { fields });
  return site;
}

export function cleanName(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') throw new ApiError(400, 'BAD_REQUEST', '"name" must be text.');
  // eslint-disable-next-line no-control-regex
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, MAX_NAME);
}

export function cleanStage(value: unknown, fallback: DraftStage): DraftStage {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !(DRAFT_STAGES as readonly string[]).includes(value))
    throw new ApiError(400, 'BAD_REQUEST', `"stage" must be one of ${DRAFT_STAGES.join(', ')}.`);
  return value as DraftStage;
}

export const fieldInStage = (field: string, stages: readonly string[]): boolean =>
  stages.some((stage) =>
    (STAGE_FIELDS[stage as keyof typeof STAGE_FIELDS] ?? []).some(
      (p) => field === p || field.startsWith(`${p}.`) || field.startsWith(`${p}[`),
    ),
  );
