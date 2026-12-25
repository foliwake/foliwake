// A check of storage with a diagnosis, step by step: are the key variables set, does the bucket answer,
// may the key list it, is it empty (or this site's own earlier copy), may the key write, read back, write
// conditionally (what publishing needs) and delete its own test files, and (on this server's disk) is
// there room. The first failing step stops the check; the steps after it are not run. A missing variable
// stops it before any request is sent.
//
// Test files go under `_probe/move-<random>/` and only they are deleted. A bucket is never created; a
// local folder is not made either (the move makes it). Answers hold fixed texts, HTTP statuses and S3
// error codes only; `detail` keeps the engine's own messages for the server's log.
import { randomBytes } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { StorageKind } from '../../shared/storage-kind.js';
import { readSiteBinding } from '../../sites/binding-records.js';
import { fileBucketRoot } from '../../sites/storage-config.js';
import { type BucketAdmin, bucketAdmin } from '../../store/bucket-admin.js';
import { checkStoreCapabilities, deleteProbeObject, ensureBucket, openStore, probeKeys } from '../../store/index.js';
import type { S3StoreOptions } from '../../store/s3.js';
import type { Store } from '../../store/types.js';
import { isCatalogKey } from './protected-keys.js';
import { PROBE_STEPS } from './probe-types.js';
import type { KeyVariable, ProbeOptions, ProbeReport, ProbeStep, ProbeStepId, ProbeSubject } from './probe-types.js';
import { STEP_TEXTS } from './probe-texts.js';
import { diagnosticOf, providerOf, withoutValues } from './provider-answer.js';

export { providerOf };

export { PROBE_STEPS } from './probe-types.js';
export type { KeyVariable, ProbeOptions, ProbeReport, ProbeStep, ProbeStepId, ProbeSubject } from './probe-types.js';

/** Free space a move asks for, relative to the size of the site. */
const SPACE_FACTOR = 1.2;
const PROBE_PREFIX = '_probe/';
const SITE_JSON = 'site.json';

interface Run {
  subject: ProbeSubject;
  options: ProbeOptions;
  report: ProbeReport;
  config: S3StoreOptions;
  admin: BucketAdmin;
  store: Store;
  local: boolean;
  /** Local disk: the site's folder is not there yet (the move makes it). */
  folderLater: boolean;
}

function stepsFor(mode: ProbeOptions['mode'], kind: StorageKind): ProbeStepId[] {
  return PROBE_STEPS.filter(
    (id) => (id !== 'empty' || mode === 'target') && (id !== 'space' || (mode === 'target' && kind === 'local')),
  );
}

function set(run: Run, id: ProbeStepId, outcome: Omit<ProbeStep, 'id'>): void {
  const step = run.report.steps.find((candidate) => candidate.id === id);
  if (step) Object.assign(step, outcome);
}

function failed(run: Run, id: ProbeStepId, message: string, error?: unknown): false {
  const provider = error === undefined ? undefined : providerOf(error);
  set(run, id, { ok: false, message, ...(provider ? { provider } : {}) });
  if (error !== undefined) run.report.detail.push(diagnosticOf(id, error));
  return false;
}

function checkEnv(run: Run): boolean {
  const [variable] = run.subject.missing;
  if (variable === 'keyIdEnv') return failMissing(run, variable, STEP_TEXTS.envKeyIdMissing);
  if (variable === 'secretEnv') return failMissing(run, variable, STEP_TEXTS.envSecretMissing);
  set(run, 'env', { ok: true, message: run.local ? STEP_TEXTS.envLocal : STEP_TEXTS.envSet });
  return true;
}

function failMissing(run: Run, variable: KeyVariable, message: string): false {
  set(run, 'env', { ok: false, message, variable, code: 'STORAGE_KEYS_MISSING' });
  return false;
}

/**
 * Whether `folder` can be made: its nearest existing folder (itself, when it exists) is a folder this
 * process may write in. Nothing is made here; the move makes the folder when it starts.
 */
async function canMakeFolder(folder: string): Promise<boolean> {
  let nearest = folder;
  while (!existsSync(nearest) && path.dirname(nearest) !== nearest) nearest = path.dirname(nearest);
  try {
    if (!(await stat(nearest)).isDirectory()) return false;
    await access(nearest, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function reachLocal(run: Run): Promise<boolean> {
  if (existsSync(fileBucketRoot(run.config.endpoint, run.config.bucket))) {
    set(run, 'reach', { ok: true, message: STEP_TEXTS.reachLocal });
    return true;
  }
  const home = fileURLToPath(run.config.endpoint);
  if (run.options.mode === 'current' || !(await canMakeFolder(home)))
    return failed(run, 'reach', STEP_TEXTS.reachNoFolder);
  run.folderLater = true;
  set(run, 'reach', { ok: true, message: STEP_TEXTS.reachLocalLater });
  return true;
}

function reachText(error: unknown): string {
  const { kind, status } = (error ?? {}) as { kind?: string; status?: number | null };
  if (kind === 'missing_bucket') return STEP_TEXTS.reachMissing;
  return status === 401 || status === 403 ? STEP_TEXTS.reachDenied : STEP_TEXTS.reachFailed;
}

async function checkReach(run: Run): Promise<boolean> {
  if (run.local) return reachLocal(run);
  try {
    await ensureBucket(run.store, { create: false });
  } catch (error) {
    return failed(run, 'reach', reachText(error), error);
  }
  set(run, 'reach', { ok: true, message: STEP_TEXTS.reachOk });
  return true;
}

/** What a bucket holds beside test files and `site.json`: nothing, only keys of a media catalog, or files. */
type Contents = 'nothing' | 'catalog' | 'files';

/** The contents of the bucket (of the current storage: of its first page). */
async function contentsOf(run: Run): Promise<Contents> {
  let contents: Contents = 'nothing';
  for await (const page of run.admin.list()) {
    const keys = page.map(({ key }) => key).filter((key) => !key.startsWith(PROBE_PREFIX) && key !== SITE_JSON);
    if (keys.some((key) => !isCatalogKey(key))) return 'files';
    if (keys.length > 0) contents = 'catalog';
    if (run.options.mode === 'current') return contents;
  }
  return contents;
}

async function checkList(run: Run): Promise<Contents | null> {
  if (run.folderLater) {
    set(run, 'list', { ok: true, message: STEP_TEXTS.emptyOk });
    return 'nothing';
  }
  try {
    const contents = await contentsOf(run);
    set(run, 'list', { ok: true, message: STEP_TEXTS.listOk });
    return contents;
  } catch (error) {
    failed(run, 'list', STEP_TEXTS.listFailed, error);
    return null;
  }
}

async function checkEmpty(run: Run, contents: Contents): Promise<boolean> {
  const binding = run.folderLater ? null : await readSiteBinding(run.store).catch(() => 'unreadable' as const);
  if (binding === 'unreadable') return failEmpty(run, 'STORAGE_TARGET_FOREIGN', STEP_TEXTS.emptyForeign);
  if (binding) {
    const own = binding.site === run.subject.siteId && binding.storage_target === run.subject.storageTarget;
    if (!own) return failEmpty(run, 'STORAGE_TARGET_FOREIGN', STEP_TEXTS.emptyForeign);
    // This site's copy, but only a recorded move may go on from it: anything else is refused like any files.
    const recorded = (await run.options.ownCopyRecorded?.(binding)) ?? false;
    if (!recorded) return failEmpty(run, 'STORAGE_TARGET_NOT_EMPTY', STEP_TEXTS.emptyOwnUnrecorded);
    run.report.own = true;
    set(run, 'empty', { ok: true, message: STEP_TEXTS.emptyOwn });
    return true;
  }
  // What a cancelled move or a removed old copy of this very site leaves there (media-catalog.md §2.4).
  const isEmpty = contents === 'nothing' || (contents === 'catalog' && (await isOwnLeftover(run)));
  if (!isEmpty) return failEmpty(run, 'STORAGE_TARGET_NOT_EMPTY', STEP_TEXTS.emptyNot);
  set(run, 'empty', { ok: true, message: STEP_TEXTS.emptyOk });
  return true;
}

const isOwnLeftover = async (run: Run): Promise<boolean> =>
  (await run.options.catalogLeftover?.(run.store).catch(() => false)) ?? false;

function failEmpty(run: Run, code: string, message: string): false {
  set(run, 'empty', { ok: false, message, code });
  return false;
}

async function checkWrite(run: Run, key: string, body: Buffer): Promise<boolean> {
  try {
    const put = await run.store.putCreateOnly(key, body, 'application/octet-stream');
    if (put.status !== 'created') return failed(run, 'write', STEP_TEXTS.writeFailed);
  } catch (error) {
    return failed(run, 'write', STEP_TEXTS.writeFailed, error);
  }
  set(run, 'write', { ok: true, message: STEP_TEXTS.writeOk });
  return true;
}

async function checkRead(run: Run, key: string, body: Buffer): Promise<boolean> {
  try {
    const got = await run.store.get(key);
    if (got.status !== 'ok' || !got.body.equals(body)) return failed(run, 'read', STEP_TEXTS.readFailed);
  } catch (error) {
    return failed(run, 'read', STEP_TEXTS.readFailed, error);
  }
  set(run, 'read', { ok: true, message: STEP_TEXTS.readOk });
  return true;
}

async function checkConditional(run: Run, prefix: string): Promise<boolean> {
  const report = await checkStoreCapabilities(run.store, { prefix }).catch((error: unknown) => ({
    ok: false,
    failures: [error instanceof Error ? error.message : String(error)],
  }));
  if (!report.ok) {
    run.report.detail.push(`conditional: ${report.failures.length} capability check(s) failed`);
    return failed(run, 'conditional', STEP_TEXTS.conditionalFailed);
  }
  set(run, 'conditional', { ok: true, message: STEP_TEXTS.conditionalOk });
  return true;
}

/** Deletes the probe's own keys (and only those), then proves each one gone; the error of the delete. */
async function removeProbeKeys(run: Run, keys: readonly string[]): Promise<unknown> {
  let error: unknown;
  try {
    if (run.local) await run.admin.remove(keys);
    else for (const key of keys) await deleteProbeObject(run.store, key);
  } catch (caught) {
    error = caught;
  }
  run.report.leftover = await leftovers(run, keys);
  return error;
}

async function checkDelete(run: Run, keys: readonly string[]): Promise<void> {
  const error = await removeProbeKeys(run, keys);
  if (error !== undefined || run.report.leftover.length > 0) {
    failed(run, 'delete', STEP_TEXTS.deleteFailed, error);
    return;
  }
  set(run, 'delete', { ok: true, message: STEP_TEXTS.deleteOk });
}

/**
 * After a write that failed: it may still have been stored (an answer lost on the way back). The key is
 * deleted all the same; only a key that is still there makes the delete step fail.
 */
async function cleanUpFailedWrite(run: Run, key: string): Promise<void> {
  const error = await removeProbeKeys(run, [key]);
  if (run.report.leftover.length > 0) failed(run, 'delete', STEP_TEXTS.deleteFailed, error);
}

async function leftovers(run: Run, keys: readonly string[]): Promise<string[]> {
  const left: string[] = [];
  for (const key of keys) if (await run.admin.exists(key).catch(() => true)) left.push(key);
  return left;
}

async function checkWrites(run: Run): Promise<void> {
  if (run.folderLater) {
    for (const id of ['write', 'read', 'conditional', 'delete'] as const)
      set(run, id, { ok: null, message: STEP_TEXTS.notNeeded });
    return;
  }
  const prefix = `${PROBE_PREFIX}move-${randomBytes(8).toString('hex')}/`;
  const key = `${prefix}write-check`;
  const body = randomBytes(32);
  if (!(await checkWrite(run, key, body))) return cleanUpFailedWrite(run, key);
  if (await checkRead(run, key, body)) await checkConditional(run, prefix);
  await checkDelete(run, [key, ...probeKeys(prefix).all]);
}

async function checkSpace(run: Run): Promise<void> {
  const needed = run.options.neededBytes ?? null;
  if (needed === null) {
    set(run, 'space', { ok: null, message: STEP_TEXTS.spaceUnknown });
    return;
  }
  const free = (await run.admin.freeBytes()) ?? 0;
  Object.assign(run.report, { free, needed });
  const enough = free >= Math.ceil(needed * SPACE_FACTOR);
  if (enough) set(run, 'space', { ok: true, message: STEP_TEXTS.spaceOk });
  else set(run, 'space', { ok: false, message: STEP_TEXTS.spaceLow, code: 'STORAGE_TARGET_NO_SPACE' });
}

function runOf(subject: ProbeSubject, options: ProbeOptions): Run {
  const steps = stepsFor(options.mode, subject.kind).map((id): ProbeStep => ({ id, ok: null }));
  const report: ProbeReport = { ok: false, steps, own: false, leftover: [], detail: [] };
  const { accessKeyId, secretAccessKey } = subject.store;
  const config = { ...subject.store, accessKeyId: accessKeyId ?? '', secretAccessKey: secretAccessKey ?? '' };
  const local = subject.kind === 'local';
  return {
    subject,
    options,
    report,
    config,
    admin: bucketAdmin(config),
    store: openStore(config),
    local,
    folderLater: false,
  };
}

/** Runs the steps in order until one fails. */
async function runSteps(run: Run): Promise<void> {
  if (!checkEnv(run) || !(await checkReach(run))) return;
  const contents = await checkList(run);
  if (contents === null) return;
  if (run.options.mode === 'target' && !(await checkEmpty(run, contents))) return;
  await checkWrites(run);
  const stopped = run.report.steps.some((step) => step.ok === false);
  if (!stopped && run.report.steps.some((step) => step.id === 'space')) await checkSpace(run);
}

/** Checks the storage; never throws for what the storage answers (a failed step says it). */
export async function probeStorage(subject: ProbeSubject, options: ProbeOptions): Promise<ProbeReport> {
  const run = runOf(subject, options);
  await runSteps(run);
  const values = [subject.store.accessKeyId, subject.store.secretAccessKey];
  run.report.detail = run.report.detail.map((line) => withoutValues(line, values));
  run.report.ok = run.report.steps.every((step) => step.ok !== false) && run.report.steps[0]?.ok === true;
  return run.report;
}
