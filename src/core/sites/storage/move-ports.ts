// What a run of a storage move gets from core (../../../operations/storage-move/run-types.ts): progress on
// the operation row, a stop asked for, the commit boundary, the site entry written at its revision, the
// settings read again, and the caches.
import { deployLockOf } from '../../code/deploy-operation.js';
import type { DatabaseSync } from 'node:sqlite';

import { type MoveRun, runHeld } from '../../../operations/storage-move/move-runs.js';
import { recordRefWrite } from '../../../operations/storage-move/ref-writes.js';
import type { MoveStore } from '../../../operations/storage-move/move-store.js';
import type { MoveStep } from '../../../operations/storage-move/records.js';
import type { PassOptions } from '../../../operations/storage-move/copy.js';
import type { RunPorts } from '../../../operations/storage-move/run-types.js';
import type { JsonObject } from '../../../sites/store/types.js';
import { toCoreFailure } from '../../errors.js';
import { organizationOf } from '../../grants.js';
import type { WorkContext } from '../../operations/executor.js';
import { readSiteEntry, writeSiteEntry } from '../../sources/site-entry.js';
import { withoutValues } from '../../../operations/storage-move/provider-answer.js';
import { storageRefusal } from './errors.js';
import { refreshSiteCaches } from './move-caches.js';
import { type MovePlaces, entryOf, recordedPlace } from './move-places.js';
import { stepsAt } from './move-steps.js';

const COMMIT_TRIES = 5;
const FOLLOW_WAIT_MS = 30_000;
const FOLLOW_EVERY_MS = 250;
const CANCEL_POLL_MS = 500;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const samePlace = (a: JsonObject, b: JsonObject): boolean =>
  JSON.stringify(entryOf(recordedPlace(a))) === JSON.stringify(entryOf(recordedPlace(b)));

/**
 * Points the site's entry at the new storage, at the revision it was read at; read again and tried again
 * when another write moved it (only `storage` is the move's). Already there: done (a resumed commit).
 */
async function commitEntry(work: WorkContext, run: MoveRun): Promise<void> {
  const target = entryOf(run.to);
  for (let attempt = 1; ; attempt += 1) {
    const at = await readSiteEntry(work.runtime, run.site);
    const storage = (at.entry.storage ?? {}) as JsonObject;
    if (samePlace(storage, target)) return;
    if (!samePlace(storage, entryOf(run.from))) throw storageRefusal('STORAGE_CHANGED');
    try {
      await writeSiteEntry(work.runtime, at, run.site, { ...at.entry, storage: target }, work.principal);
      return;
    } catch (error) {
      if (toCoreFailure(error).coreError.code !== 'CONFIG_CONFLICT' || attempt >= COMMIT_TRIES) throw error;
    }
  }
}

/** Whether the site's settings, read again, name the new storage (waits a little for a service's reload). */
async function settingsFollow(work: WorkContext, run: MoveRun): Promise<boolean> {
  const deadline = Date.now() + FOLLOW_WAIT_MS;
  for (;;) {
    const fresh = await work.runtime.freshSiteSettings(run.site);
    if (fresh?.storageTarget === run.toTarget) return true;
    if (Date.now() >= deadline) return false;
    await pause(FOLLOW_EVERY_MS);
  }
}

/**
 * A stop asked for: the signal (the executor's heartbeat), or the cancel request on the operation row, read
 * at most twice a second. And, before every object, whether the move row is still this operation's running
 * move (recovery settled it, or a cancel took it): the run then takes no new object.
 */
function stopWatch(work: WorkContext, store: MoveStore, moveId: string): () => boolean {
  let checkedAt = 0;
  let requested = false;
  const sql = 'SELECT cancel_requested FROM core_operations WHERE id = ?';
  return () => {
    if (work.signal.aborted || requested) return true;
    requested = !runHeld(store.db, moveId, work.operation.id);
    if (requested || Date.now() - checkedAt < CANCEL_POLL_MS) return requested;
    checkedAt = Date.now();
    requested = Number(store.db.prepare(sql).get(work.operation.id)?.cancel_requested) === 1;
    return requested;
  };
}

/** The executor's commit boundary, and the move row still this operation's running move. */
function commitBoundaryOf(work: WorkContext, run: MoveRun) {
  return (db: DatabaseSync) => {
    if (!runHeld(db, run.id, work.operation.id)) return 'claim-lost' as const;
    return work.commitBoundary(db);
  };
}

/** Bounds of the copy and the check of this operation (none: the defaults). */
export const moveTestBounds: { pass?: Pick<PassOptions, 'concurrency' | 'retryDelayMs'>; switchWaitMs?: number } = {};

export function movePorts(work: WorkContext, store: MoveStore, run: MoveRun, places: MovePlaces) {
  const { settings, runtime } = work;
  const shouldStop = stopWatch(work, store, run.id);
  // A last guard: the keys of both places are hidden from any line (the lines hold fixed fields and keys).
  const keys = [places.fromConfig, places.toConfig].flatMap((config) => [config.accessKeyId, config.secretAccessKey]);
  const log = (line: string): void => runtime.logDetail(withoutValues(line, keys));
  const progress = (step: MoveStep, stage: string): void => {
    work.steps(stepsAt(step));
    work.stage(stage);
  };
  const ports: RunPorts = {
    operation: work.operation.id,
    site: {
      org: organizationOf(work.site),
      id: run.site,
      stateDir: settings.stateDir,
      dbPath: settings.dbPath,
      lockWaitMs: settings.lockWaitMs,
    },
    deployLock: deployLockOf(settings.stateDir),
    ...places,
    shouldStop,
    progress,
    commitBoundary: commitBoundaryOf(work, run),
    commitEntry: () => commitEntry(work, run),
    settingsFollow: () => settingsFollow(work, run),
    refreshCaches: async () => refreshSiteCaches(await runtime.siteSettings(run.site), run.id, log),
    log,
    ...(moveTestBounds.switchWaitMs === undefined ? {} : { switchWaitMs: moveTestBounds.switchWaitMs }),
  };
  // A move back records each ref it writes over the old copy's own, before the write is sent.
  const onRefWrite = (key: string, sha256: string) => recordRefWrite(store.db, run.id, key, sha256);
  const recorded = run.ontoPrevious ? { onRefWrite } : {};
  const passOptions = { ...moveTestBounds.pass, shouldStop, ownPreviousCopy: run.ontoPrevious, ...recorded };
  return { ...ports, passOptions };
}
