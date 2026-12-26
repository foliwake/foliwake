// One run of a storage move, from where its row says it got to the end:
//   copy     bind the new storage (its own site.json), list both, copy every write-once object
//   verify   read each one back from the new storage and compare its SHA-256
//   switch   catch-up rounds without a lock, then the switch under the locks (./switch.ts), then the sweep
//   caches   drop the site's HTML from each configured cache
// Every phase can run again: a run that stopped, failed or died goes on in a new run; an object already
// checked is not read again. Before the fence a stop is honoured between objects; after it the run goes on.
import { existsSync } from 'node:fs';

import { writeStoreBinding } from '../../sites/binding.js';
import { fileBucketRoot, isFileEndpoint } from '../../sites/storage-config.js';
import { ensureBucket, openStore } from '../../store/index.js';
import { CatalogMove } from './catalog-move.js';
import { copyPass } from './copy.js';
import { recordStorageCheck, recordStorageUsage } from './ledger.js';
import { listSource, listTargetOnce } from './listing.js';
import { addWarning, finishRun, markRun, setCreatedTarget, setRunState } from './move-runs.js';
import {
  type MoveContext,
  type MoveInput,
  type MoveTotals,
  type RunOutcome,
  moveTestHooks,
  phaseReached,
} from './run-types.js';
import { dropProtectedRows } from './protected-keys.js';
import { moveReceipts } from './receipts.js';
import type { MoveCounts } from './records.js';
import { saveTargetRefs } from './saved-refs.js';
import { sweep } from './sweep.js';
import { switchStorage } from './switch.js';
import { verifyPass } from './verify.js';

/** Catch-up rounds before the switch, and what a round may find for the switch to go on without another. */
const CONVERGE_ROUNDS = 3;
const SMALL_DELTA_OBJECTS = 200;
const SMALL_DELTA_BYTES = 64 * 1024 * 1024;

export { moveTestHooks };

/** Makes the new storage this site's copy: its folder (local disk) and its own `site.json`. */
async function bindTarget(context: MoveContext): Promise<void> {
  const { ports, run, store } = context;
  const config = ports.toConfig;
  const local = isFileEndpoint(config.endpoint);
  const made = local && !existsSync(fileBucketRoot(config.endpoint, config.bucket));
  await ensureBucket(openStore(config), { create: local });
  if (made) setCreatedTarget(store.db, run.id);
  // The record names this site and the new storage; an existing one must name the same (a resumed move).
  const site = { id: run.site, storageTarget: run.toTarget, stateDir: ports.site.stateDir, dbPath: '', store: config };
  await writeStoreBinding(openStore(config), site, { createdAt: new Date().toISOString(), adopted: false });
  // Asked again now that no other site can take the storage: the check of the plan is long ago.
  await context.catalog.requireUnused();
  await phaseReached('bound');
}

const stageOf = (verb: string, counts: MoveCounts, done: number): string =>
  `${verb}: ${done.toLocaleString('en')} of ${counts.objectsTotal.toLocaleString('en')} files`;

/** The pass options of a step: progress in words, and a stop between objects. */
function passFor(context: MoveContext, step: 'copy' | 'verify') {
  const { ports } = context;
  const onProgress = (counts: MoveCounts) => {
    const done = step === 'copy' ? counts.objectsCopied : counts.objectsVerified;
    ports.progress(step, stageOf(step === 'copy' ? 'copy' : 'check', counts, done));
  };
  return { ...context.pass, onProgress };
}

/** Lists both places and copies every write-once object; answers whether a stop ended it. */
async function copyStep(context: MoveContext): Promise<boolean> {
  const { store, run, from, to, ports } = context;
  setRunState(store.db, run.id, ports.operation, 'copying', 'copy');
  ports.progress('copy', 'copy: listing the files');
  await bindTarget(context);
  await listTargetOnce(store.ledger, run.id, to.admin);
  // A move back writes its refs over the old copy's own: they are kept, so a cancel can put them back.
  if (run.ontoPrevious) await saveTargetRefs(store.db, run.id, to);
  await listSource(store.ledger, run.id, from.admin);
  const copied = await copyPass(store.ledger, run.id, from, to, { ...passFor(context, 'copy'), mutable: 'skip' });
  if (!copied.stopped) await phaseReached('copied');
  return copied.stopped;
}

async function verifyStep(context: MoveContext): Promise<boolean> {
  const { store, run, from, to, ports } = context;
  setRunState(store.db, run.id, ports.operation, 'verifying', 'verify');
  const checked = await verifyPass(store.ledger, run.id, from, to, passFor(context, 'verify'));
  if (!checked.stopped) await phaseReached('verified');
  return checked.stopped;
}

/** Carries the media catalog over without a lock: the switch then reads only what was saved since. */
function followCatalog({ catalog, ports }: MoveContext): Promise<boolean> {
  ports.progress('switch', 'switch: copying the media catalog');
  return catalog.follow({ mayStop: true });
}

/** Copies and checks what appeared since, a few rounds, until a round finds little. */
async function converge(context: MoveContext): Promise<boolean> {
  const { store, run, from, to, ports } = context;
  setRunState(store.db, run.id, ports.operation, 'verifying', 'switch');
  for (let round = 1; round <= CONVERGE_ROUNDS; round += 1) {
    if (ports.shouldStop()) return true;
    ports.progress('switch', `switch: copying what changed meanwhile (round ${round})`);
    const delta = await listSource(store.ledger, run.id, from.admin);
    const before = (await store.ledger.refreshCounts(run.id)).bytesCopied;
    const copied = await copyPass(store.ledger, run.id, from, to, { ...context.pass, mutable: 'skip' });
    if (copied.stopped) return true;
    const bytes = (await store.ledger.refreshCounts(run.id)).bytesCopied - before;
    if ((await verifyPass(store.ledger, run.id, from, to, context.pass)).stopped) return true;
    if (delta.added + delta.changed <= SMALL_DELTA_OBJECTS && bytes <= SMALL_DELTA_BYTES) break;
  }
  if (!(await followCatalog(context))) return true;
  await moveReceipts(context);
  await phaseReached('converged');
  return false;
}

/** Copy, check and catch up, before the fence; answers whether a stop ended it. */
async function beforeSwitch(context: MoveContext): Promise<boolean> {
  if (await copyStep(context)) return true;
  if (await verifyStep(context)) return true;
  return converge(context);
}

const TOTALS_SQL = `SELECT COUNT(*) AS objects, COALESCE(SUM(size), 0) AS bytes, COALESCE(SUM(wrote), 0) AS wrote
  FROM storage_move_objects WHERE move_id = ?`;

function totalsOf(context: MoveContext): MoveTotals {
  const row = context.store.db.prepare(TOTALS_SQL).get(context.run.id) as Record<string, number>;
  const objects = Number(row.objects);
  const copied = Number(row.wrote);
  return { objects, bytes: Number(row.bytes), copied, alreadyThere: objects - copied };
}

/** What the new storage holds now, counted as the storage summary counts it (its test files left out). */
async function usageOf({ to }: MoveContext) {
  const all = await to.admin.count();
  const probes = await to.admin.count('_probe/');
  return { objects: all.objects - probes.objects, bytes: all.bytes - probes.bytes, truncated: all.truncated };
}

/** The caches, then the record of what the site's storage holds now, then the move is done. */
async function finish(context: MoveContext) {
  const { ports, run, store } = context;
  setRunState(store.db, run.id, ports.operation, 'finishing', 'caches');
  ports.progress('caches', 'caches: refreshing the pages of the site');
  const caches = await ports.refreshCaches();
  if (caches.some((cache) => !cache.ok)) {
    const message = 'A cache could not be refreshed; it serves the same pages until they expire.';
    addWarning(store.db, run.id, { code: 'CACHE_REFRESH_FAILED', message });
  }
  const totals = totalsOf(context);
  const at = new Date().toISOString();
  const usage = { ...(await usageOf(context)), countedAt: at };
  await recordStorageUsage(ports.site.dbPath, run.site, usage);
  await recordStorageCheck(ports.site.dbPath, run.site, { at, read: true, write: true, by: 'move' });
  finishRun(store.db, run.id, ports.operation);
  return { totals, caches };
}

/** A run after a fence: nobody writes the site now, but the locks are not held for the long read of the catalog. */
async function afterFence(context: MoveContext): Promise<boolean> {
  await context.catalog.requireUnused();
  return !(await followCatalog(context));
}

/** Runs the move from where its row is to the end, or to a stop. */
export async function runMove(input: MoveInput): Promise<RunOutcome> {
  const [from, to] = moveTestHooks.places?.(input.from, input.to) ?? [input.from, input.to];
  const run: MoveContext = { ...input, from, to, catalog: new CatalogMove(input) };
  dropProtectedRows(run.store.db, run.run.id);
  if (!run.run.committedAt) {
    if (await (run.run.fencedAt ? afterFence(run) : beforeSwitch(run))) return { stopped: true };
    if ((await switchStorage(run)) === 'stopped') return { stopped: true };
  }
  if (!run.run.sweptAt) {
    await sweep(run);
    markRun(run.store.db, run.run.id, run.ports.operation, 'swept');
    await phaseReached('swept');
  }
  return { stopped: false, ...(await finish(run)) };
}
