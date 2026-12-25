// `sites.resetStoragePlan` and `sites.resetStorage`: the
// owner's one action that recreates a site's storage, instead of the hand-run sequence (new state,
// emptied bucket, `code prepare`, `source sync`) whose wrong order ends in «storage bound to another
// site or state».
//
// The reset is a long operation of its own kind. Its row stays in the site's state database: the
// operations journal is kept while every other table of it is emptied (archived first). Its steps:
//   archive-state  the state database copied whole, the old storage's other state moved aside
//   clear-state    the state database's engine tables emptied (the journal and the lock stay)
//   clear-storage  the site's objects deleted from its own bucket (site.json last)
//   bind           bucket and state bound to the site again (the binding check's `init`)
//   code-prepare   a `code.prepare` of the commit live code came from: release 1, code and no pages
//   sync           a `sources.sync` of every enabled source; preview and publication stay with people
// The first four run under the site's reset lock, deploy lock and state lock; the last two are
// operations of their own, which the reset accepts and waits for. Its progress is kept in
// `<stateDir>/reset-storage.json`: a reset that stopped says the step, and the next one goes on there.
import { checkBinding } from '../../sites/binding.js';
import type { CredentialedSite } from '../../sites/config.js';
import { hasLive } from '../../operations/site-creation.js';
import {
  RESET_STEPS,
  type ResetMarker,
  type ResetStep,
  STORAGE_PREFIX,
  StorageResetError,
  archiveState,
  awaitEarlierDeletes,
  checkStorageOwner,
  clearResetMarker,
  clearStateTables,
  commitOf,
  countStorage,
  newArchiveName,
  noteDeleting,
  readHeads,
  readResetMarker,
  readStateHistory,
  refuseCatalogReset,
  resetLockOf,
  sweepStorage,
  writeResetMarker,
} from '../../operations/storage-reset.js';
import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { withStateLease } from '../../sources/snapshots.js';
import { openStore } from '../../store/index.js';
import { deployLockOf } from '../code/deploy-operation.js';
import { type CoreError, CoreFailure, refusal, toCoreFailure } from '../errors.js';
import { requireGrant, requireSiteAccess } from '../grants.js';
import { executorOf } from '../operations/executor-of.js';
import type { Handler, Work, WorkContext } from '../operations/executor.js';
import type { Operation, OperationKind, Step } from '../operations/schemas.js';
import { openOperationTable } from '../operations/table.js';
import { waitFor } from '../operations/wait.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import type { CoreContext } from '../trpc.js';
import { type ResetStoragePlan, type ResetStorageResult, type resetStorageInput, resetStorageWork } from './reset-storage-schema.js';
import { credentialedSite } from './settings.js';
import { refuseWhileMoving } from './storage/moving.js';
import type { z } from 'zod';

/** How long the reset waits for its `code.prepare` and its `sync`. */
const STEP_WAIT_MS = 6 * 60 * 60 * 1000;

const busy = () => refusal('RESET_STORAGE_BUSY', 'busy', 'Other operations of this site are queued or running, or another reset runs; wait for them (`operation list`), then reset again. Nothing was changed.');

const OWNER_ONLY = {
  'site.reset-storage': "Only the installation's owner may reset a site's storage.",
  'site.move-storage': "Only the installation's owner may move a site's storage or check where it could go.",
} as const;

/** An organisation admin's role is not enough: the installation's owner resets or moves storage. */
export async function requireOwner(
  ctx: CoreContext,
  siteId: string,
  action: keyof typeof OWNER_ONLY = 'site.reset-storage',
): Promise<CoreSite> {
  const site = await requireSiteAccess(ctx, siteId, action);
  if (!requireGrant(ctx.grant).installation) throw refusal('INSTALLATION_REQUIRED', 'forbidden', OWNER_ONLY[action]);
  return site;
}

/** Whether a reset, or the rest of one that stopped, would still empty the storage. */
const isStorageLeft = (marker: ResetMarker | null): boolean => !marker?.done.includes('clear-storage');

/** What a reset would lose and do. Reads only; a part it cannot read is said so, not guessed. */
export async function planResetStorage(runtime: CoreRuntime, site: CoreSite, rev?: string): Promise<ResetStoragePlan> {
  const settings = await credentialedSite(runtime, site.id);
  const scrub = scrubberFor(site.privateValues);
  const marker = await readResetMarker(settings.stateDir);
  const heads = await readHeads(settings).catch(() => ({ live: null, preview: null }));
  const scrubbed = <T extends { sourceRevision: string | null }>(head: T | null) => head && { ...head, sourceRevision: head.sourceRevision === null ? null : scrub(head.sourceRevision) };
  let storage: ResetStoragePlan['storage'] = null;
  let storageProblem: CoreError | null = null;
  try {
    storage = { ...(await countStorage(settings)), prefix: STORAGE_PREFIX };
    if (isStorageLeft(marker)) await refuseCatalogReset(settings);
  } catch (error) {
    runtime.logDetail(String(error instanceof Error ? error.stack : error));
    storageProblem = toCoreFailure(error).coreError;
  }
  const history = await readStateHistory(settings.dbPath);
  const fromLive = commitOf(heads.live?.sourceRevision ?? null);
  const code = rev ? { rev, from: 'input' as const } : marker ? { rev: marker.rev, from: 'earlier-reset' as const } : fromLive ? { rev: fromLive, from: 'live' as const } : { rev: null, from: 'head' as const };
  return {
    site: site.id,
    confirm: site.id,
    live: scrubbed(heads.live),
    preview: scrubbed(heads.preview),
    history: history && { publisherOperations: history.publisherOperations, committedReleases: history.committedReleases, branchOperations: history.branchOperations, pageJournal: history.pageJournal },
    storage,
    storageProblem,
    unfinishedOperations: history?.unfinishedOperations ?? 0,
    code,
    sources: settings.sources.filter((source) => source.enabled).map((source) => source.id),
    steps: [...RESET_STEPS],
    resume: marker && { done: marker.done, startedAt: marker.startedAt, archive: marker.archive },
  };
}

/** Checks the confirmation and that nothing else runs, then accepts the reset; answers the operation. */
export async function acceptResetStorage(ctx: CoreContext, input: z.output<typeof resetStorageInput>): Promise<Operation> {
  const site = await requireOwner(ctx, input.site);
  if (input.confirm !== site.id) throw refusal('RESET_CONFIRMATION_MISMATCH', 'invalid', 'The confirmation is not this site\'s id; nothing was changed. Type the site id exactly to reset its storage.');
  const settings = await credentialedSite(ctx.runtime, site.id);
  await refuseWhileMoving(settings.dbPath, site.id);
  const table = await openOperationTable(settings.dbPath);
  try {
    if (table.unfinished(site.id).length > 0) throw busy();
  } finally {
    table.close();
  }
  // Refused at once, before anything is accepted, when the bucket is not this site's (checked again as the reset starts).
  const marker = await readResetMarker(settings.stateDir);
  if (isStorageLeft(marker)) {
    await checkStorageOwner(settings, { resuming: marker !== null });
    await refuseCatalogReset(settings);
  }
  const work = resetStorageWork.parse({ site: site.id, ...(input.rev === undefined ? {} : { rev: input.rev }), ...(input.allowWorkingFolder === undefined ? {} : { allowWorkingFolder: input.allowWorkingFolder }) });
  return executorOf(ctx.runtime).submit({ runtime: ctx.runtime, grant: requireGrant(ctx.grant), site, kind: 'site.reset-storage', input: work, idempotencyKey: input.idempotencyKey ?? null });
}

/** The reset stopped at `step`: the cause's code and fixed text, and how to go on. */
function stopped(step: ResetStep, error: unknown): CoreFailure {
  const cause = isCoreError(error) ? error : toCoreFailure(error).coreError;
  const message = `The reset stopped at step "${step}" (${cause.code}: ${cause.message}) Fix that, then run the reset again: it goes on from this step, and nothing done before it is repeated.`;
  return new CoreFailure({ code: 'RESET_STORAGE_STOPPED', category: cause.category, retryable: true, message }, error);
}

const isCoreError = (value: unknown): value is CoreError => value !== null && typeof value === 'object' && !(value instanceof Error) && typeof (value as CoreError).code === 'string' && typeof (value as CoreError).message === 'string';

function stepsOf(done: readonly ResetStep[], current: ResetStep | null, state: Step['state'] = 'running'): Step[] {
  return RESET_STEPS.map((name) => ({ name, state: done.includes(name) ? 'succeeded' : name === current ? state : 'pending' }));
}

/** The work of `sites.resetStorage`: one reset of a site at a time (its lock, held to the end). */
export const resetStorageHandler: Handler = async (work) => {
  const input = resetStorageWork.parse(work.input);
  const site = await credentialedSite(work.runtime, work.site.id);
  try {
    return await withFileLock(resetLockOf(site.stateDir), () => resetWork(work, site, input), { waitMs: 0 });
  } catch (error) {
    throw error instanceof FileLockBusy ? busy() : error;
  }
};

async function resetWork(work: WorkContext, site: CredentialedSite, input: z.output<typeof resetStorageWork>): Promise<Work> {
  const table = await openOperationTable(site.dbPath);
  try {
    if (table.unfinished(site.id).some((row) => row.operation.id !== work.operation.id)) throw busy();
  } finally {
    table.close();
  }
  const earlier = await readResetMarker(site.stateDir);
  if (earlier && (earlier.site !== site.id || earlier.storageTarget !== site.storageTarget)) throw new StorageResetError('RESET_STORAGE_MARKER_INVALID', 'the progress record names other storage');
  const now = new Date();
  const marker: ResetMarker = earlier ?? { schema: 'site-reset-storage/1', site: site.id, storageTarget: site.storageTarget, startedAt: now.toISOString(), archive: newArchiveName(now), rev: null, done: [] };
  if (input.rev !== undefined && !marker.done.includes('code-prepare')) marker.rev = input.rev;
  // Before anything is archived: the bucket must be this site's.
  if (isStorageLeft(marker)) await checkStorageOwner(site, { resuming: earlier !== null });
  if (!earlier && input.rev === undefined) marker.rev = commitOf((await readHeads(site)).live?.sourceRevision ?? null);
  await writeResetMarker(site.stateDir, marker);

  if (earlier !== null) {
    work.stage('waiting until deletes of the stopped run can no longer land');
    await awaitEarlierDeletes(site.stateDir, marker);
  }

  const step = async (name: ResetStep, fn: () => Promise<void>): Promise<void> => {
    if (marker.done.includes(name)) return;
    work.stage(name);
    work.steps(stepsOf(marker.done, name));
    try {
      await fn();
    } catch (error) {
      work.steps(stepsOf(marker.done, name, 'failed'));
      throw stopped(name, error);
    }
    marker.done.push(name);
    await writeResetMarker(site.stateDir, marker);
    work.steps(stepsOf(marker.done, null));
  };

  // The destructive steps: no deploy, sync, preview or publication of this site meanwhile.
  await withFileLock(deployLockOf(site.stateDir), () => withStateLease(site, 'reset storage', () => new Date(), async (db) => {
    if (isStorageLeft(marker)) await refuseCatalogUnderLease(site, marker);
    await step('archive-state', () => archiveState(site.stateDir, marker.archive, db));
    await step('clear-state', async () => {
      clearStateTables(db);
      await settleOldDeliveries(site);
    });
    await step('clear-storage', async () => {
      await checkStorageOwner(site, { resuming: true });
      await noteDeleting(site.stateDir, marker);
      marker.objectsDeleted = (marker.objectsDeleted ?? 0) + (await sweepStorage(site));
    });
    await step('bind', async () => void (await checkBinding({ store: openStore(site.store), site, intent: 'init' })));
  }), { waitMs: 0 }).catch((error: unknown) => {
    throw error instanceof FileLockBusy ? busy() : error;
  });

  await step('code-prepare', async () => {
    // An earlier run made release 1 already: it is not made again.
    if (marker.codePrepare === undefined && (await hasLive(site))) marker.codePrepare = { operation: null, state: 'succeeded', siteRelease: null, codeRelease: null };
    if (marker.codePrepare?.state === 'succeeded') return;
    const done = await runStep(work, 'code.prepare', { site: site.id, ...(marker.rev ? { rev: marker.rev } : {}) });
    const result = (done.result ?? {}) as { siteRelease?: string | null; codeRelease?: string | null };
    marker.codePrepare = { operation: done.id, state: done.state, siteRelease: result.siteRelease ?? null, codeRelease: result.codeRelease ?? null };
  });
  let sync: Operation | null = null;
  await step('sync', async () => {
    sync = await runStep(work, 'sync', { site: site.id, target: { all: true }, ...(input.allowWorkingFolder ? { allowWorkingFolder: true } : {}) });
  });
  await clearResetMarker(site.stateDir);
  const result: ResetStorageResult = {
    site: site.id,
    archive: marker.archive,
    objectsDeleted: marker.objectsDeleted ?? 0,
    resumed: earlier !== null,
    codePrepare: marker.codePrepare ?? { operation: null, state: 'succeeded', siteRelease: null, codeRelease: null },
    sync: { operation: (sync as Operation | null)?.id ?? null, state: (sync as Operation | null)?.state ?? 'succeeded' },
  };
  return { outcome: { state: 'succeeded', result, steps: stepsOf(marker.done, null), delivery: { state: 'not_required' } } };
}

/** The last look before anything is archived or deleted; a reset refused before its first step leaves no record. */
async function refuseCatalogUnderLease(site: CredentialedSite, marker: ResetMarker): Promise<void> {
  try {
    await refuseCatalogReset(site);
  } catch (error) {
    if (marker.done.length === 0) await clearResetMarker(site.stateDir);
    throw error;
  }
}

/** Accepts one of the reset's own operations with the reset's grant and waits for it; refused unless it succeeded. */
async function runStep(work: WorkContext, kind: OperationKind, input: Record<string, unknown>): Promise<Operation> {
  const accepted = await executorOf(work.runtime).submit({ runtime: work.runtime, grant: work.grant, site: work.site, kind, input, idempotencyKey: null });
  const table = await openOperationTable(work.settings.dbPath);
  let done: Operation;
  try {
    done = await waitFor(table, { site: work.site.id, id: accepted.id, until: 'commit', timeoutMs: STEP_WAIT_MS });
  } finally {
    table.close();
  }
  if (done.state === 'succeeded') return done;
  throw done.error ?? refusal('RESET_STEP_UNFINISHED', 'unavailable', `The ${kind} operation of the reset ended ${done.state}; \`operation get\` shows it.`);
}

/** Old operations still waiting for a cache refresh: their releases are gone, nobody waits for them any more. */
async function settleOldDeliveries(site: CredentialedSite): Promise<void> {
  const table = await openOperationTable(site.dbPath);
  try {
    for (const row of table.deliveryPending(site.id)) table.settleDelivery(row.operation.id, { state: 'failed', reason: 'the storage of the site was reset; this refresh no longer applies' });
  } finally {
    table.close();
  }
}
