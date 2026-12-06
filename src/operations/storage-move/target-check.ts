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
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import type { StorageKind } from '../../shared/storage-kind.js';
import { readSiteBinding } from '../../sites/binding-records.js';
import { fileBucketRoot } from '../../sites/storage-config.js';
import { type BucketAdmin, bucketAdmin } from '../../store/bucket-admin.js';
import { checkStoreCapabilities, deleteProbeObject, ensureBucket, openStore, probeKeys } from '../../store/index.js';
import type { S3StoreOptions } from '../../store/s3.js';
import type { Store } from '../../store/types.js';
import { STEP_TEXTS } from './probe-texts.js';

export const PROBE_STEPS = [
  'env',
  'reach',
  'list',
  'empty',
  'write',
  'read',
  'conditional',
  'delete',
  'space',
] as const;
export type ProbeStepId = (typeof PROBE_STEPS)[number];
export type KeyVariable = 'keyIdEnv' | 'secretEnv';

export interface ProbeStep {
  id: ProbeStepId;
  /** null: not run (an earlier step stopped the check), or not needed yet. */
  ok: boolean | null;
  message?: string;
  /** What failed, as a stable code (`empty`: STORAGE_TARGET_NOT_EMPTY or STORAGE_TARGET_FOREIGN). */
  code?: string;
  variable?: KeyVariable;
  provider?: { status: number; code: string | null };
}

export interface ProbeSubject {
  siteId: string;
  kind: StorageKind;
  /** The store settings as the loader resolved them; key values may be null when a variable is not set. */
  store: Omit<S3StoreOptions, 'accessKeyId' | 'secretAccessKey'> & {
    accessKeyId: string | null;
    secretAccessKey: string | null;
  };
  /** `<normalized endpoint>/<bucket>`: what this site's `site.json` names in its own copy. */
  storageTarget: string;
  /** The key variables that are named and not set. */
  missing: readonly KeyVariable[];
}

export interface ProbeOptions {
  /** `target`: storage to move to (also: empty, and space on local disk). `current`: the site's own storage. */
  mode: 'target' | 'current';
  /** Bytes the site holds now (the free-space step); null when not known. */
  neededBytes?: number | null;
}

export interface ProbeReport {
  ok: boolean;
  steps: ProbeStep[];
  /** The bucket is this site's own earlier copy (its `site.json` names this site and this target). */
  own: boolean;
  /** Test files that could not be proven deleted (`_probe/…` keys only). */
  leftover: string[];
  free?: number;
  needed?: number;
  /** The engine's own messages, for the server's log only (they can name the bucket). */
  detail: string[];
}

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
  if (error !== undefined) run.report.detail.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
  return false;
}

const S3_CODE = /HTTP \d{3} ([A-Za-z0-9.]{1,64})(?=\s|$)/;
const LIST_STATUS = /failed with (\d{3})/;

/** The provider's HTTP status and S3 error code of a failed request, when the error says them. */
export function providerOf(error: unknown): ProbeStep['provider'] | undefined {
  const message = error instanceof Error ? error.message : '';
  const raw = (error as { status?: unknown } | null)?.status;
  const status = typeof raw === 'number' ? raw : Number(LIST_STATUS.exec(message)?.[1] ?? Number.NaN);
  if (!Number.isInteger(status) || status < 100 || status > 599) return undefined;
  return { status, code: S3_CODE.exec(message)?.[1] ?? null };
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

async function isWritableFolder(folder: string): Promise<boolean> {
  try {
    await access(folder, constants.W_OK);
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
  if (run.options.mode === 'current' || !(await isWritableFolder(home)))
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

/** Whether the bucket holds anything but test files and `site.json` (the current storage: one page). */
async function holdsOtherObjects(run: Run): Promise<boolean> {
  for await (const page of run.admin.list()) {
    if (page.some((item) => !item.key.startsWith(PROBE_PREFIX) && item.key !== SITE_JSON)) return true;
    if (run.options.mode === 'current') return false;
  }
  return false;
}

async function checkList(run: Run): Promise<boolean | null> {
  if (run.folderLater) {
    set(run, 'list', { ok: true, message: STEP_TEXTS.emptyOk });
    return false;
  }
  try {
    const other = await holdsOtherObjects(run);
    set(run, 'list', { ok: true, message: STEP_TEXTS.listOk });
    return other;
  } catch (error) {
    failed(run, 'list', STEP_TEXTS.listFailed, error);
    return null;
  }
}

async function checkEmpty(run: Run, other: boolean): Promise<boolean> {
  const binding = run.folderLater ? null : await readSiteBinding(run.store).catch(() => 'unreadable' as const);
  if (binding === 'unreadable') return failEmpty(run, 'STORAGE_TARGET_FOREIGN', STEP_TEXTS.emptyForeign);
  if (binding) {
    const own = binding.site === run.subject.siteId && binding.storage_target === run.subject.storageTarget;
    if (!own) return failEmpty(run, 'STORAGE_TARGET_FOREIGN', STEP_TEXTS.emptyForeign);
    run.report.own = true;
    set(run, 'empty', { ok: true, message: STEP_TEXTS.emptyOwn });
    return true;
  }
  if (other) return failEmpty(run, 'STORAGE_TARGET_NOT_EMPTY', STEP_TEXTS.emptyNot);
  set(run, 'empty', { ok: true, message: STEP_TEXTS.emptyOk });
  return true;
}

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
    run.report.detail.push(...report.failures.map((failure) => `conditional: ${failure}`));
    return failed(run, 'conditional', STEP_TEXTS.conditionalFailed);
  }
  set(run, 'conditional', { ok: true, message: STEP_TEXTS.conditionalOk });
  return true;
}

/** Deletes the probe's own keys (and only those), then proves each one gone. */
async function checkDelete(run: Run, keys: readonly string[]): Promise<void> {
  let error: unknown;
  try {
    if (run.local) await run.admin.remove(keys);
    else for (const key of keys) await deleteProbeObject(run.store, key);
  } catch (caught) {
    error = caught;
  }
  const left = await leftovers(run, keys);
  run.report.leftover = left;
  if (error !== undefined || left.length > 0) {
    failed(run, 'delete', STEP_TEXTS.deleteFailed, error);
    return;
  }
  set(run, 'delete', { ok: true, message: STEP_TEXTS.deleteOk });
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
  if (!(await checkWrite(run, key, body))) return;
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
  const other = await checkList(run);
  if (other === null) return;
  if (run.options.mode === 'target' && !(await checkEmpty(run, other))) return;
  await checkWrites(run);
  const stopped = run.report.steps.some((step) => step.ok === false);
  if (!stopped && run.report.steps.some((step) => step.id === 'space')) await checkSpace(run);
}

/** Checks the storage; never throws for what the storage answers (a failed step says it). */
export async function probeStorage(subject: ProbeSubject, options: ProbeOptions): Promise<ProbeReport> {
  const run = runOf(subject, options);
  await runSteps(run);
  run.report.ok = run.report.steps.every((step) => step.ok !== false) && run.report.steps[0]?.ok === true;
  return run.report;
}
