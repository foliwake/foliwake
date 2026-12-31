// The one configuration file of an admin process: reading it
// with its revision, building a candidate from an edit, validating the
// candidate with the CLI's own loader, and replacing the file atomically.
//
// - Revision = `sha256:` of the file's exact bytes.
// - A candidate is the current parsed JSON with only the targeted site entry
//   (or shared keys) replaced; every other entry keeps its content and order.
// - Validation is parseProjectConfig() from src/sites/config.ts — the same
//   whole-registry rules as every CLI command. No second schema.
// - `sources` are merged by source ID (src/admin/sources.ts mergeSources):
//   operator-only settings stay exactly as in the file; removing/renaming a
//   source stays CLI-only.
import { createHash, randomBytes } from 'node:crypto';
import { chmod, link, lstat, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Env } from '@foliwake/release-formats/brand';
import { ConfigError, type ProjectConfig, parseProjectConfig } from '../sites/config.js';
import { ApiError } from './errors.js';
import { FileLockBusy, withFileLock } from '../shared/file-lock.js';
import { type SourceEditCode, fieldOfSourceProblem, mergeSources } from './sources.js';
import { sourceFieldText } from '../sources/problem-fields.js';

export type JsonObject = Record<string, unknown>;
export const isObject = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v);

/** §4: fixed for an existing site; changing them needs a migration, not an edit. */
export const BOUND_FIELDS = ['id', 'storage.endpoint', 'storage.bucket', 'stateDir'] as const;
// Site keys an edit may set or remove (decision C).
// Address keys (managed addresses, src/sites/addresses.ts): absent = managed when the file has
// installation `addresses`, so removing one is "reset to managed".
const EDITABLE_KEYS = ['code', 'sources', 'liveHosts', 'liveAliases', 'previewBaseHost', 'previewTokenEnv', 'cache', 'previewUrl', 'liveUrl', 'branchHostDomain', 'media', 'codeRelease'] as const;
const EDITABLE_STORAGE_KEYS = ['region', 'accessKeyEnv', 'secretKeyEnv'] as const;

export const revisionOf = (bytes: Uint8Array): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** Output format of every write (§4): two-space JSON and a final newline. */
export const serializeConfig = (raw: unknown): Buffer => Buffer.from(`${JSON.stringify(raw, null, 2)}\n`, 'utf8');

/** The file as read: bytes, revision and parsed JSON (or why it could not be parsed). */
export interface ConfigSnapshot {
  file: string;
  exists: boolean;
  bytes: Buffer | null;
  revision: string | null;
  raw: unknown;
  parseError: string | null;
  /**
   * A server whose sites are in its database (src/admin/project-snapshot.ts): `raw` is then the file's
   * settings with the stored sites, and writes go to the file and the store separately.
   */
  stored?: StoredSnapshot;
}

/** What a composed snapshot was made of. */
export interface StoredSnapshot {
  fileRaw: JsonObject;
  fileRevision: string;
  sitesRevision: number;
  /** Each stored site's revision, which an edit of it expects. */
  siteRevisions: Record<string, number>;
}

export async function readConfigFile(file: string): Promise<ConfigSnapshot> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { file, exists: false, bytes: null, revision: null, raw: undefined, parseError: null };
    throw error;
  }
  let raw: unknown;
  let parseError: string | null = null;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    parseError = `invalid JSON: ${(error as SyntaxError).message}`;
  }
  return { file, exists: true, bytes, revision: revisionOf(bytes), raw, parseError };
}

const getPath = (value: unknown, dotted: string): unknown => dotted.split('.').reduce<unknown>((o, k) => (isObject(o) ? o[k] : undefined), value);

// `requested` laid over `current`, keeping current's key order: keys of
// `current` that `requested` lacks are removed, new keys are appended.
function replaceOrdered(current: unknown, requested: unknown): unknown {
  if (!isObject(current) || !isObject(requested)) return structuredClone(requested);
  const out: JsonObject = {};
  for (const key of Object.keys(current)) if (Object.hasOwn(requested, key)) out[key] = structuredClone(requested[key]);
  for (const key of Object.keys(requested)) if (!Object.hasOwn(out, key)) out[key] = structuredClone(requested[key]);
  return out;
}

/**
 * A read-only key the browser sent back exactly as the entry has it (`org` on a server whose sites are in
 * its database): not an edit. The entry keeps the stored value either way.
 */
function sentBackUnchanged(current: JsonObject, requested: JsonObject, key: string): boolean {
  return Object.hasOwn(current, key) && isDeepStrictEqual(requested[key], current[key]);
}

/** An edited site entry and the refusals found while building it. */
export interface SiteEdit {
  entry: JsonObject;
  /** Bound fields the request tried to change → 422 FIELD_BOUND. */
  bound: Record<string, string>;
  /** Keys the dashboard does not edit → 422 CONFIG_INVALID. */
  fields: Record<string, string>;
  /** A refused `sources` edit (operator-only, removal) → 422 with this code. */
  sourceCode: SourceEditCode | null;
  /** Source IDs of the file the request no longer lists (removal/rename; CLI-only). */
  removedSources: string[];
}

/**
 * Builds the new entry of an existing site from the request (the full entry
 * as the browser has it). Editable keys are taken from the request (absent =
 * removed); bound fields must be unchanged; every other key of the file entry
 * is kept as it is, in its position.
 */
export function editSiteEntry(current: JsonObject, requested: unknown): SiteEdit {
  if (!isObject(requested)) throw new ApiError(400, 'BAD_REQUEST', 'The request needs "site": the site entry.');
  const bound: Record<string, string> = {};
  const fields: Record<string, string> = {};
  for (const field of BOUND_FIELDS) {
    const given = getPath(requested, field); // absent = unchanged
    if (given !== undefined && !isDeepStrictEqual(given, getPath(current, field))) {
      bound[field] = 'Bound to this site; it cannot change here (a move needs a migration or the CLI adoption procedure).';
    }
  }
  const editable = new Set<string>(EDITABLE_KEYS);
  let sourceCode: SourceEditCode | null = null;
  let removedSources: string[] = [];
  for (const key of Object.keys(requested)) {
    if (key === 'id' || key === 'stateDir' || key === 'storage' || editable.has(key)) continue;
    if (sentBackUnchanged(current, requested, key)) continue;
    fields[key] = `"${key}" cannot be changed through the dashboard.`;
  }
  let mergedSources: unknown[] | null = null;
  if (editable.has('sources')) {
    if (!Object.hasOwn(requested, 'sources')) {
      fields.sources = 'Removing every source is CLI-only; send the "sources" list.';
      sourceCode = 'SOURCE_REMOVAL_CLI_ONLY';
    } else {
      const merge = mergeSources(current.sources, requested.sources);
      Object.assign(fields, merge.fields);
      sourceCode = merge.code ?? sourceCode;
      removedSources = merge.removed;
      mergedSources = merge.sources;
    }
  }
  const entry: JsonObject = {};
  const requestedStorage = isObject(requested.storage) ? requested.storage : null;
  for (const key of Object.keys(current)) {
    if (key === 'storage' && isObject(current.storage) && requestedStorage) {
      const storage: JsonObject = {};
      for (const sub of Object.keys(current.storage)) {
        if ((EDITABLE_STORAGE_KEYS as readonly string[]).includes(sub)) {
          if (Object.hasOwn(requestedStorage, sub)) storage[sub] = structuredClone(requestedStorage[sub]);
        } else storage[sub] = structuredClone(current.storage[sub]);
      }
      for (const sub of Object.keys(requestedStorage)) {
        if (Object.hasOwn(storage, sub) || ['endpoint', 'bucket'].includes(sub)) continue;
        if ((EDITABLE_STORAGE_KEYS as readonly string[]).includes(sub)) storage[sub] = structuredClone(requestedStorage[sub]);
        else fields[`storage.${sub}`] = `"storage.${sub}" cannot be changed through the dashboard.`;
      }
      entry.storage = storage;
    } else if (key === 'sources' && mergedSources) {
      entry.sources = mergedSources;
    } else if (editable.has(key)) {
      if (Object.hasOwn(requested, key)) entry[key] = replaceOrdered(current[key], requested[key]);
    } else {
      entry[key] = structuredClone(current[key]); // bound or not editable here: as in the file
    }
  }
  for (const key of Object.keys(requested)) {
    if (editable.has(key) && !Object.hasOwn(entry, key)) entry[key] = structuredClone(requested[key]);
  }
  return { entry, bound, fields, sourceCode, removedSources };
}

/** Problems of a candidate, by field of the edited site (or shared key) and the rest. */
export interface Validation {
  valid: boolean;
  fields: Record<string, string>;
  problems: string[];
  project: ProjectConfig | null;
}

// Field a loader problem of the edited site refers to (null: not one field).
function fieldOfSiteProblem(message: string): string | null {
  if (/^unknown key "([^"]+)"/.test(message)) return /^unknown key "([^"]+)"/.exec(message)?.[1] ?? null;
  if (/^invalid live host/.test(message) || /^managed live host/.test(message)) return 'liveHosts';
  if (/^managed preview host/.test(message)) return 'previewBaseHost';
  if (/^declare both "storage\.accessKeyEnv"/.test(message)) return 'storage.accessKeyEnv';
  const quoted = /^"([A-Za-z.]+)"/.exec(message);
  return quoted?.[1] ?? null;
}

// Field of a whole-registry problem that names the edited site (null: not one field).
function fieldOfRegistryProblem(message: string): string | null {
  if (/^site id "/.test(message)) return 'id';
  if (/same storage target/.test(message)) return 'storage.bucket';
  if (/same stateDir/.test(message)) return 'stateDir';
  if (/^live host .* is assigned to both/.test(message) || /^live host .* falls under preview host/.test(message)) return 'liveHosts';
  if (/^preview host/.test(message)) return 'previewBaseHost';
  if (/^site "[^"]*": "previewUrl"/.test(message)) return 'previewUrl';
  return null;
}

/**
 * Validates a candidate file content with the CLI loader. `siteIndex`/`siteId`
 * name the edited site so its problems are reported by field; `shared` maps
 * listener/cache problems to their keys.
 */
export async function validateCandidate({ raw, file, env, siteIndex = null, siteId = null }: { raw: unknown; file: string; env: Env; siteIndex?: number | null; siteId?: string | null }): Promise<Validation> {
  const fields: Record<string, string> = {};
  const problems: string[] = [];
  const add = (field: string, message: string): void => {
    if (fields[field]?.split('; ').includes(message)) return; // the same text once (two overlapping paths)
    fields[field] = fields[field] ? `${fields[field]}; ${message}` : message;
  };
  try {
    const project = await parseProjectConfig({ raw, file, env, localProjects: false }); // the dashboard's sites have storage
    return { valid: true, fields, problems, project };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    for (const problem of error.problems) {
      const site = /^sites\[(\d+)\](?: \([^)]*\))?: (.*)$/s.exec(problem);
      if (site) {
        const own = Number(site[1]) === siteIndex;
        const rawSite = own && isObject(raw) && Array.isArray(raw.sites) ? raw.sites[siteIndex ?? -1] : null;
        const sourceField = own ? fieldOfSourceProblem(site[2] ?? '', isObject(rawSite) ? rawSite.sources : undefined) : null;
        const field = sourceField ?? (own ? fieldOfSiteProblem(site[2] ?? '') : null);
        // A source problem is shown at its field in plain words (sourceFieldText).
        if (field) add(field, sourceField ? sourceFieldText(site[2] ?? '') : (site[2] ?? problem));
        else problems.push(problem);
        continue;
      }
      const listener = /^(listeners\.(?:livePort|previewPort)) /.exec(problem);
      if (listener?.[1]) {
        add(listener[1], problem);
        continue;
      }
      const addresses = /^(?:unknown key )?"(addresses(?:\.[A-Za-z]+)?)"/.exec(problem);
      if (addresses?.[1]) {
        add(addresses[1], problem);
        continue;
      }
      if (/^"cache" must be/.test(problem)) {
        add('cache.url', problem);
        continue;
      }
      const registryField = siteId && problem.includes(`"${siteId}"`) ? fieldOfRegistryProblem(problem) : null;
      if (registryField) add(registryField, problem);
      else problems.push(problem);
    }
    return { valid: false, fields, problems, project: null };
  }
}

// fsync of a directory so the rename survives a crash; best effort (not every platform allows it).
async function syncDirectory(dir: string): Promise<void> {
  let handle;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch {
    /* not supported here */
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** The lock that every writer of a configuration file takes, also in other processes. */
export const configLockOf = (file: string): string => path.join(path.dirname(file), `.${path.basename(file)}.lock`);

/**
 * Replaces `file` with `bytes` atomically (§4): a temp file in the same
 * directory (`.<name>.<pid>.<random>.tmp`), fsync, the original's mode, then
 * rename over the original. `expectedRevision` is checked again right before
 * the rename; null means the file must not exist (it is then created with
 * link(), which never replaces a file that appeared meanwhile). Any failure
 * leaves the previous complete file and removes the temp file.
 */
export async function writeConfigAtomic(file: string, bytes: Uint8Array, { expectedRevision }: { expectedRevision: string | null }): Promise<void> {
  const dir = path.dirname(file);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let mode: number | null = null;
  // The server passes the real path (symlinks resolved at start). If the file
  // has since been replaced by a link, renaming over it would turn the link
  // into a regular file and leave its target stale — refuse instead.
  if (await lstat(file).then((s) => s.isSymbolicLink(), () => false)) {
    throw Object.assign(new Error(`${file} is now a symbolic link`), { code: 'ESYMLINK' });
  }
  try {
    mode = (await stat(file)).mode & 0o7777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let created = false;
  try {
    const handle = await open(temp, 'wx', mode ?? 0o644);
    created = true;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (mode !== null) await chmod(temp, mode);
    // The revision check and the rename under one lock shared by every writer of this file (also in
    // other processes): a check passed is still true at the rename, so no writer loses another's change.
    await withFileLock(configLockOf(file), async () => {
      const now = await readConfigFile(file);
      if (now.revision !== expectedRevision) throw conflict(now.revision);
      if (expectedRevision === null) {
        try {
          await link(temp, file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw conflict((await readConfigFile(file)).revision);
          throw error;
        }
        await unlink(temp);
      } else {
        await rename(temp, file);
      }
      created = false;
    }).catch((error: unknown) => {
      throw error instanceof FileLockBusy ? conflict(null) : error;
    });
    await syncDirectory(dir);
  } finally {
    if (created) await unlink(temp).catch(() => {});
  }
}

export function conflict(currentRevision: string | null): ApiError {
  return new ApiError(409, 'CONFIG_CONFLICT', 'The configuration file changed since this page loaded it (another tab or an editor). Nothing was saved. Reload the configuration and apply your change again.', {
    currentRevision,
  });
}
