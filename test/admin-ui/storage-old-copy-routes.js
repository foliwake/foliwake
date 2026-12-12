// Synthetic answers of core's cancel of a storage move and of the removal of the kept old copy, for the
// dashboard's browser tests and screenshots, as src/core/sites/storage/side-schemas.ts shapes them: the move
// views of a cancel, the cancel's and the removal's operations with their results, the removal plan, and the
// refusals in core's fixed words. Installed on top of storage-run-routes.js (it changes that file's move).
import { OLD_COPY, SUMMARIES } from './storage-routes.js';
import { MOVES } from './storage-run-routes.js';

const SITE = 'learn';
const CANCEL_OP = 'op_cancel_1';
const REMOVE_OP = 'op_remove_1';

function today(hh, mm) {
  const date = new Date();
  date.setHours(hh, mm, 0, 0);
  return date.toISOString();
}

const noActions = { can: { stop: false, resume: false, cancel: false } };

/** The move views of a cancel: running, ended, and one whose cancel stopped (it may be cancelled again). */
export const CANCEL_MOVES = {
  cancelling: { ...MOVES.stopped, state: 'cancelling', operation: CANCEL_OP, ...noActions },
  cancelStopped: {
    ...MOVES.stopped,
    state: 'cancelling',
    operation: CANCEL_OP,
    can: { ...noActions.can, cancel: true },
  },
  cancelled: {
    ...MOVES.stopped,
    state: 'cancelled',
    operation: CANCEL_OP,
    finishedAt: today(10, 50),
    updatedAt: today(10, 50),
    ...noActions,
  },
};

/** A stopped and a failed move that may still be cancelled (before their switch). */
export const CANCELLABLE = {
  stopped: { ...MOVES.stopped, can: { stop: false, resume: true, cancel: true } },
  failed: { ...MOVES.failed, can: { stop: false, resume: true, cancel: true } },
};

const operation = (kind, id, fields) => ({
  id,
  kind,
  org: 'default',
  site: SITE,
  state: 'running',
  cancellable: false,
  cancelRequested: false,
  startedAt: today(10, 48),
  ...fields,
});

const cancelResult = (fields) => ({
  site: SITE,
  move: MOVES.stopped.id,
  deleted: 1284,
  bindingRestored: false,
  refsRestored: 0,
  refsLeftChanged: 0,
  ...fields,
});

/** The cancel's operation (`operations.get`) in each state. */
export const CANCEL_OPS = {
  running: operation('site.cancel-storage-move', CANCEL_OP, {}),
  done: operation('site.cancel-storage-move', CANCEL_OP, { state: 'succeeded', result: cancelResult({}) }),
  refsLeft: operation('site.cancel-storage-move', CANCEL_OP, {
    state: 'succeeded',
    result: cancelResult({ deleted: 12, refsRestored: 2, refsLeftChanged: 3 }),
  }),
  stopped: operation('site.cancel-storage-move', CANCEL_OP, {
    state: 'failed',
    error: {
      code: 'STORAGE_CANCEL_INTERRUPTED',
      category: 'internal',
      message: 'Cancelling the storage move stopped unexpectedly (its process is gone). Cancel it again: it goes on.',
    },
  }),
};

const removeResult = { site: SITE, move: OLD_COPY.move, kind: 'local', deleted: 3912 };

/** The removal's operation in each state. */
export const REMOVE_OPS = {
  running: operation('site.remove-old-storage', REMOVE_OP, {}),
  done: operation('site.remove-old-storage', REMOVE_OP, { state: 'succeeded', result: removeResult }),
  stopped: operation('site.remove-old-storage', REMOVE_OP, {
    state: 'failed',
    error: {
      code: 'STORAGE_REMOVE_INTERRUPTED',
      category: 'internal',
      message: 'Removing the old copy stopped unexpectedly (its process is gone). Remove it again: it goes on.',
    },
  }),
};

/** Core's refusals, in its fixed words (src/core/sites/storage/errors.ts). */
export const REFUSALS = {
  foreign: {
    code: 'STORAGE_TARGET_FOREIGN',
    category: 'conflict',
    message: 'The new storage holds another Foliwake site.',
  },
  busy: {
    code: 'STORAGE_MOVE_BUSY',
    category: 'busy',
    message:
      'Other work of the site did not end in time, an operation awaits recovery (`operation recover`), or the ' +
      'last deletes of a stopped cancel or removal may still reach that storage. Nothing was changed: try ' +
      'again in a minute (a stopped move: resume it).',
  },
  previousForeign: {
    code: 'STORAGE_PREVIOUS_FOREIGN',
    category: 'conflict',
    message:
      "The old copy's storage does not hold only this site's old copy any more (the site or another site " +
      'uses it, or it names another site). Nothing was deleted.',
  },
  moving: {
    code: 'STORAGE_MOVING',
    category: 'busy',
    message: "A move of this site's storage is not finished; resume it or wait for it. Nothing was changed.",
  },
};

const plan = {
  site: SITE,
  confirm: SITE,
  previous: { move: OLD_COPY.move, kind: 'local', folder: OLD_COPY.folder },
  objects: OLD_COPY.objects,
  bytes: OLD_COPY.bytes,
  asOf: OLD_COPY.asOf,
  keys: null,
  problem: null,
};

/** Removal plans: the plain one, and one core would refuse now. */
export const REMOVE_PLANS = { plain: plan, refused: { ...plan, problem: REFUSALS.previousForeign } };

/** A move back onto the kept old copy (`sites.moveStoragePlan` with `target: { kind: 'previous' }`). */
export const BACK_PLAN = {
  site: SITE,
  confirm: SITE,
  expect: { from: 'fp-r2-learn2' },
  from: {
    kind: 'r2',
    endpoint: 'https://4b1d9c07a2e5f86d31c0b9e7d4a2f1e9.r2.cloudflarestorage.com',
    bucket: 'foliwake-learn2',
  },
  to: { kind: 'local', folder: OLD_COPY.folder },
  objects: 3920,
  bytes: 2_401_000_000,
  truncated: false,
  includes: { live: true, preview: true, branchPreviews: 3, media: 214, codeReleases: 5, releases: 9 },
  largestObjectBytes: 12_000_000,
  unfinishedOperations: 0,
  ontoPrevious: true,
  resume: null,
  warnings: [],
  problem: null,
};

const rpc = (data) => ({ json: { result: { data } } });
const refusal = (error) => ({ status: 409, json: { error: { message: error.message, data: { coreError: error } } } });
const body = (route) => JSON.parse(route.request().postData() ?? 'null');
const inputOf = (route) => JSON.parse(new URL(route.request().url()).searchParams.get('input'));

function routeCancel(page, moves, state) {
  return page.route(/\/api\/rpc\/sites\.cancelStorageMove$/, (route) => {
    state.cancels.push(body(route));
    if (state.cancelError) return route.fulfill(refusal(state.cancelError));
    // Each accepted cancel is a new operation, as core admits one per request.
    const id = `op_cancel_${state.cancels.length + 1}`;
    moves.move = { ...CANCEL_MOVES.cancelling, operation: id };
    state.cancelOp = { ...CANCEL_OPS.running, id };
    return route.fulfill(rpc(state.cancelOp));
  });
}

function routeRemoval(page, storage, state) {
  page.route(/\/api\/rpc\/sites\.removePreviousStoragePlan\?/, (route) => {
    state.plans.push(inputOf(route));
    return route.fulfill(rpc(REMOVE_PLANS[state.plan]));
  });
  return page.route(/\/api\/rpc\/sites\.removePreviousStorage$/, (route) => {
    state.removals.push(body(route));
    if (state.removeError) return route.fulfill(refusal(state.removeError));
    storage.summary = 'movedRemoving';
    state.removeOp = { ...REMOVE_OPS.running, id: `op_remove_${state.removals.length + 1}` };
    return route.fulfill(rpc(state.removeOp));
  });
}

/** A plan for `target: { kind: 'previous' }` is the move back's; any other goes on to storage-run-routes.js. */
function routeBackPlan(page, state) {
  return page.route(/\/api\/rpc\/sites\.moveStoragePlan\?/, (route) => {
    const input = inputOf(route);
    if (input.target?.kind !== 'previous') return route.fallback();
    state.backPlans.push(input);
    return route.fulfill(rpc(state.backPlan));
  });
}

/**
 * With `state.holdSummary` set, the next `sites.storageSummary` read is answered with the summary as it is when
 * it arrives, but only when the test calls `state.releaseSummary()` (a slow answer); other reads go on.
 */
function routeHeldSummary(page, storage, state) {
  return page.route(/\/api\/rpc\/sites\.storageSummary\?/, (route) => {
    if (!state.holdSummary) return route.fallback();
    state.holdSummary = false;
    const answer = rpc(SUMMARIES[storage.summary]);
    state.releaseSummary = () => route.fulfill(answer);
  });
}

/** `operations.get` and `operations.list` answer the cancel's and the removal's operations. */
function routeOperations(page, state) {
  page.route(/\/api\/rpc\/operations\.list\?/, (route) => {
    const operations = [state.removeOp, state.cancelOp].filter(Boolean);
    return route.fulfill(rpc({ site: SITE, operations }));
  });
  return page.route(/\/api\/rpc\/operations\.get\?/, (route) => {
    const { id } = inputOf(route);
    state.opReads[id] = (state.opReads[id] ?? 0) + 1;
    const found = [state.cancelOp, state.removeOp].find((op) => op?.id === id);
    if (!found) return route.fulfill({ status: 404, json: { error: { message: 'No such operation.' } } });
    return route.fulfill(rpc(found));
  });
}

/**
 * Routes the cancel and the removal of learn's old copy. `moves` is storage-run-routes.js' state (a cancel
 * turns its move into `cancelling`), `storage` storage-routes.js' (a removal turns the summary into
 * `movedRemoving`). `state.cancelOp` and `state.removeOp` are the operations read back and may be changed
 * between steps; `cancels`, `removals` and `plans` record the inputs sent. `holdSummary` delays the next
 * summary read until `releaseSummary()`.
 */
export async function routeOldCopy(page, { moves, storage }, options = {}) {
  const state = { cancels: [], removals: [], plans: [], backPlans: [], opReads: {}, plan: 'plain', ...options };
  state.backPlan ??= BACK_PLAN;
  await routeBackPlan(page, state);
  await routeOperations(page, state);
  await routeHeldSummary(page, storage, state);
  await routeCancel(page, moves, state);
  await routeRemoval(page, storage, state);
  return state;
}
