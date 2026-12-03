// Configuration writes of the admin API: validate, add a site,
// edit a site, edit shared settings. Writes are serialized in-process; each
// re-reads the file, compares the revision the browser loaded (409
// CONFIG_CONFLICT otherwise), builds the candidate from the file as read,
// validates it with the CLI loader and replaces the file atomically. Saving
// never creates a bucket, initializes, adopts, publishes or touches state.
import { randomBytes } from 'node:crypto';
import { link, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Env } from '@foliwake/release-formats/brand';
import {
  type ConfigSnapshot,
  type JsonObject,
  conflict,
  editSiteEntry,
  isObject,
  revisionOf,
  serializeConfig,
  validateCandidate,
  writeConfigAtomic,
} from './config-file.js';
import { ApiError } from './errors.js';
import { readProjectSnapshot, writeComposed } from './project-snapshot.js';

export { readProjectSnapshot };
import { safeDefaults, withEffectiveAddresses } from './addresses.js';
import { registryOf, validateSiteSources } from './sources.js';
import { credentialRef } from './views.js';

export interface RestartRequirement {
  action: string;
  reason: string;
  command?: string;
}

export interface SaveResponse {
  revision: string;
  nextSteps: string[];
  restart: RestartRequirement[];
  affectedSites?: string[];
}

export interface WriteContext {
  file: string;
  env: Env;
  /** `--create`: the file may be created by the first saved site. */
  create: boolean;
  /** Who writes, for the site revisions: the session's principal (`account:acc_…`). */
  actor?: string;
}

/**
 * Serializes writes: in this process (a promise chain) and across admin
 * processes on the same file (an advisory lock file next to it,
 * `.<name>.admin-lock`). Writers that do not take the lock (an editor, a
 * script) are only detected by the revision re-check right before the rename
 * — see the server handoff §4 for the guarantees and the remaining window.
 *
 * Lock protocol:
 * - Acquire: the content `pid\nhost\ntime\ntoken` is written to a private temp
 *   file and link()ed to the lock path, so a lock is never empty and creation
 *   is atomic. The token is unique per acquisition.
 * - Release: the lock is renamed to a unique name and removed only if it still
 *   holds our token (otherwise it is put back). The lock path is never unlinked.
 * - Stale lock (owner pid gone on this host; or an empty/unreadable lock older
 *   than 10 s): broken only under a second "break" mutex, after re-reading
 *   that the lock is still the same dead owner, by renaming it to a unique
 *   name and verifying the renamed file is exactly that lock. Locks of another
 *   host are never broken (503 until removed by hand).
 */
export class WriteLock {
  #tail: Promise<unknown> = Promise.resolve();
  readonly #file: string;
  readonly #waitMs: number;

  constructor(file: string, { waitMs = 5_000 }: { waitMs?: number } = {}) {
    this.#file = file;
    this.#waitMs = waitMs;
  }

  run<T>(work: () => Promise<T>): Promise<T> {
    // The wait is bounded from the moment the request arrives, not
    // from when it reaches the head of the in-process queue.
    const until = Date.now() + this.#waitMs;
    const locked = () => withFileLock(this.#file, until, work);
    const next = this.#tail.then(locked, locked);
    this.#tail = next.catch(() => {});
    return next;
  }
}

export const lockFileOf = (file: string): string => path.join(path.dirname(file), `.${path.basename(file)}.admin-lock`);
const breakMutexOf = (lock: string): string => `${lock}.break`;

/** An abandoned empty/unreadable lock or break mutex. */
const EMPTY_LOCK_STALE_MS = 10_000;
/** A break mutex is held for a few system calls; older than this it was abandoned. */
const BREAK_MUTEX_STALE_MS = 30_000;

interface LockOwner {
  pid: number;
  host: string;
  /** Absent in locks written by an earlier build (pid/host/time only). */
  token: string | null;
}

const lockText = (token: string): string => `${process.pid}\n${hostname()}\n${new Date().toISOString()}\n${token}\n`;

function parseOwner(text: string): LockOwner | null {
  const [pid, host, , token] = text.split('\n');
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0 || !host) return null;
  return { pid: n, host, token: token || null };
}

// True only when the owner is provably gone: same host name and no such pid.
// Another host's lock is never judged dead (see the handoff for the
// container / PID-namespace caveat).
function ownerDead(owner: LockOwner): boolean {
  if (owner.host !== hostname()) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

// Creates `target` with `text` atomically and never empty (temp + link). False when it exists.
async function createExclusive(target: string, text: string): Promise<boolean> {
  const temp = `${target}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(temp, text, { flag: 'wx', mode: 0o644 });
  try {
    await link(temp, target);
    return true;
  } catch (error) {
    if (errno(error) === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(temp).catch(() => {});
  }
}

// Removes `target` only if it holds exactly `expected`: rename it to a unique
// name (only one caller can win), check, then delete the renamed file — or put
// it back when it was not the one we meant. Never unlinks `target` itself.
async function removeIfSame(target: string, expected: string): Promise<boolean> {
  const moved = `${target}.${randomBytes(8).toString('hex')}.stale`;
  try {
    await rename(target, moved);
  } catch (error) {
    if (errno(error) === 'ENOENT') return false;
    throw error;
  }
  const got = await readFile(moved, 'utf8').catch(() => null);
  if (got === expected) {
    await unlink(moved).catch(() => {});
    return true;
  }
  await link(moved, target).catch(() => {}); // not ours to remove: put it back
  await unlink(moved).catch(() => {});
  return false;
}

// Whether a lock/mutex with this text and age was abandoned.
function abandoned(text: string, ageMs: number, emptyStaleMs: number, maxAgeMs = Infinity): boolean {
  const owner = parseOwner(text);
  if (!owner) return ageMs > emptyStaleMs;
  return ownerDead(owner) || ageMs > maxAgeMs;
}

async function readWithAge(target: string): Promise<{ text: string; ageMs: number } | null> {
  try {
    const [text, info] = await Promise.all([readFile(target, 'utf8'), stat(target)]);
    return { text, ageMs: Date.now() - info.mtimeMs };
  } catch {
    return null;
  }
}

// Breaks the lock if it still is `judged` (a dead owner), under the break mutex.
async function breakStaleLock(lock: string, judged: string): Promise<void> {
  const mutex = breakMutexOf(lock);
  const mine = lockText(randomBytes(16).toString('hex'));
  if (!(await createExclusive(mutex, mine))) {
    const other = await readWithAge(mutex);
    if (other && abandoned(other.text, other.ageMs, EMPTY_LOCK_STALE_MS, BREAK_MUTEX_STALE_MS)) await removeIfSame(mutex, other.text);
    return; // retry from the top
  }
  try {
    const current = await readFile(lock, 'utf8').catch(() => null);
    // Under the mutex no other breaker can touch the lock, and a dead owner
    // cannot release it, so it is still exactly `judged` when renamed.
    if (current === judged) await removeIfSame(lock, judged);
  } finally {
    await removeIfSame(mutex, mine);
  }
}

async function withFileLock<T>(file: string, until: number, work: () => Promise<T>): Promise<T> {
  const lock = lockFileOf(file);
  const mine = lockText(randomBytes(16).toString('hex'));
  for (;;) {
    try {
      if (await createExclusive(lock, mine)) break;
    } catch (error) {
      throw new ApiError(500, 'CONFIG_WRITE_FAILED', `The configuration file could not be written (${errno(error) ?? 'unknown error'} on its lock file). The previous file is unchanged and no temporary file was left.`);
    }
    const held = await readWithAge(lock);
    if (held && abandoned(held.text, held.ageMs, EMPTY_LOCK_STALE_MS)) {
      await breakStaleLock(lock, held.text);
      continue;
    }
    if (Date.now() >= until) {
      const owner = held ? parseOwner(held.text) : null;
      const where = owner && owner.host !== hostname() ? ` It belongs to host "${owner.host}"; if no admin process runs there any more, delete ${lock} by hand.` : '';
      throw new ApiError(503, 'CONFIG_LOCKED', `Another process is writing ${path.basename(file)} (lock ${lock}). Nothing was saved; try again.${where}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try {
    return await work();
  } finally {
    await removeIfSame(lock, mine).catch(() => {});
  }
}

export const quote = (file: string): string => (/[^\w./-]/.test(file) ? JSON.stringify(file) : file);
const getPath = (value: unknown, dotted: string): unknown => dotted.split('.').reduce<unknown>((o, k) => (isObject(o) ? o[k] : undefined), value);

/**
 * §4: restart requirements computed from the changed fields of one site.
 * Callers pass entries with their effective addresses (withEffectiveAddresses)
 * so a managed site that switches to an override (or back) is compared by the
 * hosts it really serves.
 */
export function restartFor(file: string, before: unknown, after: unknown): RestartRequirement[] {
  const changed = (p: string): boolean => !isDeepStrictEqual(getPath(before, p), getPath(after, p));
  const out: RestartRequirement[] = [];
  if (['liveHosts', 'previewBaseHost', 'previewTokenEnv', 'branchHostDomain'].some(changed)) {
    out.push({ action: 'Restart serve', reason: 'Hosts or the preview token changed; the live and preview listeners read them at start.', command: `pnpm foliwake serve all --config ${quote(file)}` });
  }
  if (['liveHosts', 'cache.purgeTokenEnv'].some(changed)) {
    out.push({ action: 'Re-run cache:up', reason: 'Live hosts or the purge token changed; regenerate the cache configuration.', command: `pnpm cache:up -- --config ${quote(file)}` });
  }
  if (['code', 'sources', 'storage.region', 'storage.accessKeyEnv', 'storage.secretKeyEnv'].some(changed)) {
    out.push({ action: 'Next CLI command', reason: 'Content folder, code folder, repository or storage credentials are read by the next CLI command; a running `serve` keeps its storage settings until restarted.' });
  }
  if (changed('media')) {
    out.push({ action: 'Prepare pages again', reason: 'Who resizes images and how they load apply to pages prepared from now on; published pages keep their image addresses and loading attributes until they are previewed and published again.' });
  }
  return out;
}

export function requireRevision(body: JsonObject, snapshot: ConfigSnapshot): void {
  const given = body.revision === undefined ? undefined : body.revision;
  if (given === undefined) throw new ApiError(400, 'BAD_REQUEST', 'The request needs "revision": the configuration revision this page loaded.');
  if (given !== snapshot.revision) throw conflict(snapshot.revision);
}

export function currentRaw(snapshot: ConfigSnapshot): JsonObject {
  if (snapshot.parseError) throw new ApiError(422, 'CONFIG_INVALID', `The configuration file cannot be parsed (${snapshot.parseError}). Fix it in an editor; the dashboard never replaces it.`);
  if (!isObject(snapshot.raw) || !Array.isArray(snapshot.raw.sites)) throw new ApiError(422, 'CONFIG_INVALID', 'The configuration file does not have a "sites" list. Fix it in an editor first.');
  return snapshot.raw;
}

/**
 * Whole-file validation with the CLI loader, then the plugin-dependent checks
 * of the edited site's new/changed sources (decision B narrowed: another
 * site's — or an unchanged source's — unavailable plugin never blocks).
 */
export async function validateOrThrow(ctx: WriteContext, raw: JsonObject, siteIndex: number | null, siteId: string | null, beforeSite: JsonObject | null = null): Promise<void> {
  const v = await validateCandidate({ raw, file: ctx.file, env: ctx.env, siteIndex, siteId });
  if (!v.valid) {
    const first = v.problems[0] ?? Object.values(v.fields)[0] ?? 'The configuration is not valid.';
    throw new ApiError(422, 'CONFIG_INVALID', first, { fields: v.fields, problems: v.problems });
  }
  const sources = await sourceProblems(ctx, raw, siteIndex, siteId, beforeSite, v.project);
  if (sources.code) throw new ApiError(422, sources.code, Object.values(sources.fields)[0] ?? 'The content sources are not valid.', { fields: sources.fields, problems: sources.problems });
}

async function sourceProblems(ctx: WriteContext, raw: JsonObject, siteIndex: number | null, siteId: string | null, beforeSite: JsonObject | null, project: Awaited<ReturnType<typeof validateCandidate>>['project']) {
  const site = siteId ? project?.sites.get(siteId) : undefined;
  const afterRaw = siteIndex === null ? null : (raw.sites as unknown[])[siteIndex];
  if (!site || !isObject(afterRaw)) return { code: null, fields: {}, problems: [] };
  return validateSiteSources({ site, afterRaw, beforeRaw: beforeSite, registry: await registryOf(ctx.env) });
}

function refuseSourceEdit(edit: { sourceCode: string | null; fields: Record<string, string> }): void {
  if (edit.sourceCode) throw new ApiError(422, edit.sourceCode, Object.values(edit.fields)[0] ?? 'This source change is not possible here.', { fields: edit.fields });
}

export async function write(ctx: WriteContext, snapshot: ConfigSnapshot, raw: JsonObject): Promise<string> {
  const bytes = serializeConfig(raw);
  if (snapshot.bytes && bytes.equals(snapshot.bytes)) return snapshot.revision ?? revisionOf(bytes); // nothing changed
  if (snapshot.stored) return writeComposed(ctx.file, snapshot, raw, ctx.actor ?? 'admin:dashboard'); // sites in the database: file and store apart
  try {
    await writeConfigAtomic(ctx.file, bytes, { expectedRevision: snapshot.revision });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new ApiError(500, 'CONFIG_WRITE_FAILED', `The configuration file could not be written (${code}). The previous file is unchanged and no temporary file was left.`);
  }
  return revisionOf(bytes);
}

/** `POST /api/config/validate`: nothing is written. */
export async function validateRequest(ctx: WriteContext, body: JsonObject): Promise<{ valid: boolean; fields: Record<string, string>; problems: string[] }> {
  const snapshot = await readProjectSnapshot(ctx.file);
  const base: JsonObject = snapshot.exists ? currentRaw(snapshot) : { version: 1, sites: [] };
  const raw = structuredClone(base);
  const sites = raw.sites as unknown[];
  let siteIndex: number | null = null;
  let siteId: string | null = null;
  const extraFields: Record<string, string> = {};
  let beforeSite: JsonObject | null = null;
  if (isObject(body.shared)) applyShared(raw, body.shared);
  if (body.site !== undefined) {
    if (!isObject(body.site)) throw new ApiError(400, 'BAD_REQUEST', '"site" must be a site entry.');
    if (typeof body.siteId === 'string') {
      siteIndex = sites.findIndex((s) => isObject(s) && s.id === body.siteId);
      if (siteIndex < 0) throw new ApiError(404, 'SITE_UNKNOWN', `There is no site "${body.siteId}" in this configuration.`);
      beforeSite = sites[siteIndex] as JsonObject;
      const edit = editSiteEntry(beforeSite, body.site);
      Object.assign(extraFields, edit.fields, edit.bound);
      sites[siteIndex] = edit.entry;
      siteId = body.siteId;
    } else {
      sites.push(body.site);
      siteIndex = sites.length - 1;
      siteId = typeof body.site.id === 'string' ? body.site.id : null;
    }
  }
  const v = await validateCandidate({ raw, file: ctx.file, env: ctx.env, siteIndex, siteId });
  const sources = v.valid ? await sourceProblems(ctx, raw, siteIndex, siteId, beforeSite, v.project) : { code: null, fields: {}, problems: [] };
  const fields = { ...v.fields, ...sources.fields, ...extraFields };
  return { valid: v.valid && !sources.code && Object.keys(extraFields).length === 0, fields, problems: [...v.problems, ...sources.problems] };
}

/** `POST /api/sites`. */
export async function createSite(ctx: WriteContext, body: JsonObject): Promise<SaveResponse> {
  const snapshot = await readProjectSnapshot(ctx.file);
  if (body.revision === undefined) throw new ApiError(400, 'BAD_REQUEST', 'The request needs "revision" (null when the file does not exist yet).');
  if (body.revision !== snapshot.revision) throw conflict(snapshot.revision);
  if (!snapshot.exists && !ctx.create) throw new ApiError(404, 'CONFIG_MISSING', 'The configuration file does not exist (start `foliwake admin` with --create to create it).');
  const site = body.site;
  if (!isObject(site)) throw new ApiError(400, 'BAD_REQUEST', 'The request needs "site": the new site entry.');
  const raw: JsonObject = snapshot.exists ? structuredClone(currentRaw(snapshot)) : { version: 1, sites: [] };
  const sites = raw.sites as unknown[];
  if (typeof site.id === 'string' && sites.some((s) => isObject(s) && s.id === site.id)) {
    throw new ApiError(422, 'CONFIG_INVALID', `A site "${site.id}" already exists.`, { fields: { id: `A site "${site.id}" already exists.` } });
  }
  if (Array.isArray(site.sources) && site.sources.some((s: unknown) => isObject(s) && Object.hasOwn(s, 'operator'))) {
    throw new ApiError(422, 'SOURCE_OPERATOR_ONLY', 'Operator-only source settings ("operator") cannot be set through the dashboard; the operator adds them to the file.', { fields: { sources: 'Remove "operator" from the new sources.' } });
  }
  sites.push(structuredClone(site));
  await validateOrThrow(ctx, raw, sites.length - 1, typeof site.id === 'string' ? site.id : null);
  const revision = await write(ctx, snapshot, raw);
  const missing = [credentialRef(isObject(site.storage) ? site.storage.accessKeyEnv : undefined, ctx.env), credentialRef(isObject(site.storage) ? site.storage.secretKeyEnv : undefined, ctx.env)]
    .filter((ref) => ref?.status === 'missing')
    .map((ref) => ref?.env);
  const nextSteps = [
    ...(missing.length ? [`Set ${missing.join(' and ')} in the environment of the commands below (names only are stored in the file).`] : []),
    `pnpm foliwake code prepare --config ${quote(ctx.file)} --site ${String(site.id)} --wait`,
  ];
  return {
    revision,
    nextSteps,
    restart: [{ action: 'Start or restart serve', reason: 'A new site is served after the live and preview listeners (re)start.', command: `pnpm foliwake serve all --config ${quote(ctx.file)}` }],
  };
}

/** `PUT /api/sites/:id` (§4). */
export async function updateSite(ctx: WriteContext, siteId: string, body: JsonObject): Promise<SaveResponse> {
  const snapshot = await readProjectSnapshot(ctx.file);
  if (!snapshot.exists) throw new ApiError(404, 'SITE_UNKNOWN', `There is no site "${siteId}" in this configuration.`);
  requireRevision(body, snapshot);
  const raw = structuredClone(currentRaw(snapshot));
  const sites = raw.sites as unknown[];
  const index = sites.findIndex((s) => isObject(s) && s.id === siteId);
  if (index < 0) throw new ApiError(404, 'SITE_UNKNOWN', `There is no site "${siteId}" in this configuration.`);
  const before = sites[index] as JsonObject;
  const edit = editSiteEntry(before, body.site);
  if (Object.keys(edit.bound).length) throw new ApiError(422, 'FIELD_BOUND', 'A bound field cannot change for an existing site.', { fields: edit.bound });
  if (edit.removedSources.length) await refuseBoundRemoval(ctx, raw, index, siteId, edit);
  refuseSourceEdit(edit);
  if (Object.keys(edit.fields).length) throw new ApiError(422, 'CONFIG_INVALID', Object.values(edit.fields)[0] ?? 'Not editable.', { fields: edit.fields });
  sites[index] = edit.entry;
  await validateOrThrow(ctx, raw, index, siteId, before);
  const revision = await write(ctx, snapshot, raw);
  const defaults = safeDefaults(raw.addresses);
  return { revision, nextSteps: [], restart: restartFor(ctx.file, withEffectiveAddresses(before, defaults), withEffectiveAddresses(edit.entry, defaults)) };
}

/**
 * A removed/renamed source that is bound in the site's identity ledger is
 * refused with the foundation's own code (SOURCE_BOUND_ID_REMOVED) rather
 * than the generic CLI-only refusal.
 */
async function refuseBoundRemoval(ctx: WriteContext, raw: JsonObject, index: number, siteId: string, edit: { entry: JsonObject }): Promise<void> {
  const probe = structuredClone(raw);
  (probe.sites as unknown[])[index] = edit.entry;
  const v = await validateCandidate({ raw: probe, file: ctx.file, env: ctx.env, siteIndex: index, siteId });
  if (!v.project) return;
  const bound = await sourceProblems(ctx, probe, index, siteId, (raw.sites as unknown[])[index] as JsonObject, v.project);
  if (bound.code === 'SOURCE_BOUND_ID_REMOVED') throw new ApiError(422, bound.code, Object.values(bound.fields)[0] ?? 'A bound source cannot be removed or renamed.', { fields: bound.fields });
}

function applyShared(raw: JsonObject, body: JsonObject): void {
  if (body.listeners !== undefined) {
    if (!isObject(body.listeners)) throw new ApiError(422, 'CONFIG_INVALID', '"listeners" must be an object.', { fields: { listeners: 'Must be an object.' } });
    const current = isObject(raw.listeners) ? raw.listeners : {};
    const next: JsonObject = {};
    for (const key of Object.keys(current)) if (Object.hasOwn(body.listeners, key)) next[key] = body.listeners[key];
    for (const key of Object.keys(body.listeners)) if (!Object.hasOwn(next, key)) next[key] = body.listeners[key];
    raw.listeners = next;
  }
  if (body.cache !== undefined) {
    if (!isObject(body.cache)) throw new ApiError(422, 'CONFIG_INVALID', '"cache" must be {"url": "http://…"}.', { fields: { 'cache.url': 'Must be a URL.' } });
    raw.cache = { ...(isObject(raw.cache) ? raw.cache : {}), url: body.cache.url };
  }
}

/** `PUT /api/project/shared`: `listeners` and `cache.url`; the response names every affected site. */
export async function updateShared(ctx: WriteContext, body: JsonObject): Promise<SaveResponse> {
  const snapshot = await readProjectSnapshot(ctx.file);
  if (!snapshot.exists) throw new ApiError(409, 'CONFIG_CONFLICT', 'The configuration file does not exist yet; add a site first.', { currentRevision: null });
  requireRevision(body, snapshot);
  const raw = structuredClone(currentRaw(snapshot));
  const before = structuredClone(raw);
  applyShared(raw, body);
  await validateOrThrow(ctx, raw, null, null);
  const revision = await write(ctx, snapshot, raw);
  const restart: RestartRequirement[] = [];
  if (!isDeepStrictEqual(before.listeners, raw.listeners)) restart.push({ action: 'Restart serve', reason: 'Listener ports changed for every site.', command: `pnpm foliwake serve all --config ${quote(ctx.file)}` });
  if (!isDeepStrictEqual(before.cache, raw.cache)) restart.push({ action: 'Re-run cache:up', reason: 'The cache address changed.', command: `pnpm cache:up -- --config ${quote(ctx.file)}` });
  const affectedSites = (raw.sites as unknown[]).flatMap((s) => (isObject(s) && typeof s.id === 'string' ? [s.id] : []));
  return { revision, nextSteps: [], restart, affectedSites };
}
