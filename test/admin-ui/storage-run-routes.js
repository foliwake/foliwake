// Synthetic answers of core's storage move procedures for the dashboard's browser tests and screenshots:
// plans of a move of `learn` from this server's disk to R2 (and their refusals), and a move view for each
// state of the run, as src/core/sites/storage/move-schemas.ts shapes them. A move view holds kinds, counts,
// times and fixed texts only: no bucket, no address, no key name.
const SITE = 'learn';
const MOVE = 'sm_0123456789abcdef0123456789abcdef';

function today(hh, mm) {
  const date = new Date();
  date.setHours(hh, mm, 0, 0);
  return date.toISOString();
}

const plan = {
  site: SITE,
  confirm: SITE,
  expect: { from: 'fp-local-learn' },
  from: { kind: 'local', folder: '/data/storage/foliwake-default-learn' },
  to: {
    kind: 'r2',
    endpoint: 'https://4b1d9c07a2e5f86d31c0b9e7d4a2f1e9.r2.cloudflarestorage.com',
    bucket: 'foliwake-learn2',
  },
  objects: 3912,
  bytes: 2_400_000_000,
  truncated: false,
  includes: { live: true, preview: true, branchPreviews: 3, media: 214, codeReleases: 5, releases: 8 },
  largestObjectBytes: 12_000_000,
  unfinishedOperations: 0,
  ontoPrevious: false,
  resume: null,
  warnings: [],
  problem: null,
};

/** Plans of `sites.moveStoragePlan`: the plain one, one with remarks, one refused. */
export const PLANS = {
  copy: plan,
  remarks: {
    ...plan,
    from: { kind: 'r2', endpoint: plan.to.endpoint, bucket: 'foliwake-learn' },
    to: { kind: 'local', folder: '/data/storage/foliwake-default-learn' },
    unfinishedOperations: 2,
    warnings: [
      {
        code: 'WORKER_MAY_READ_OLD_BUCKET',
        message: 'If a Cloudflare Worker serves this site, it keeps reading the old bucket until its settings change.',
      },
    ],
  },
  refused: {
    ...plan,
    problem: {
      code: 'STORAGE_MOVING',
      category: 'busy',
      retryable: true,
      message: "A move of this site's storage is not finished; resume it or wait for it. Nothing was changed.",
    },
  },
};

const base = {
  id: MOVE,
  state: 'running',
  step: 'copy',
  from: { kind: 'local' },
  to: { kind: 'r2' },
  objects: { total: 3912, copied: 1284, verified: 0 },
  bytes: { total: 2_400_000_000, copied: 788_000_000 },
  pausePublishing: false,
  startedAt: today(10, 31),
  updatedAt: today(10, 42),
  operation: 'op_move_1',
  stalled: false,
  can: { stop: true, resume: false, cancel: false },
  serving: 'from',
};

const view = (fields) => ({ ...base, ...fields });
const waiting = { can: { stop: false, resume: true, cancel: false } };
const copiedAll = {
  objects: { total: 3912, copied: 3912, verified: 3912 },
  bytes: { total: 2_400_000_000, copied: 2_400_000_000 },
};

/** A move view for each state of the run (`sites.storageMove`). */
export const MOVES = {
  progress: view({}),
  paused: view({ pausePublishing: true }),
  verify: view({ step: 'verify', objects: { total: 3912, copied: 3912, verified: 1700 } }),
  switch: view({ step: 'switch', ...copiedAll, can: { stop: false, resume: false, cancel: false } }),
  stopping: view({ state: 'stopping', can: { stop: false, resume: false, cancel: false } }),
  stopped: view({ state: 'stopped', ...waiting }),
  stoppedPaused: view({ state: 'stopped', pausePublishing: true, ...waiting }),
  failed: view({
    state: 'failed',
    objects: { total: 3912, copied: 2140, verified: 0 },
    bytes: { total: 2_400_000_000, copied: 1_310_000_000 },
    updatedAt: today(10, 44),
    error: {
      step: 'transfer',
      code: 'STORAGE_TARGET_CHECK_FAILED',
      message: 'The new storage did not answer. Resume the move once it answers again.',
      at: today(10, 44),
      attempts: 3,
    },
    ...waiting,
  }),
  stalled: view({ state: 'failed', stalled: true, ...waiting }),
  finishing: view({
    state: 'finishing',
    step: 'caches',
    ...copiedAll,
    serving: 'to',
    switchedAt: today(10, 45),
    can: { stop: false, resume: false, cancel: false },
  }),
  done: view({
    state: 'done',
    step: 'caches',
    ...copiedAll,
    serving: 'to',
    switchedAt: today(10, 45),
    finishedAt: today(10, 46),
    updatedAt: today(10, 46),
    can: { stop: false, resume: false, cancel: false },
  }),
  donePaused: view({
    state: 'done',
    step: 'caches',
    ...copiedAll,
    pausePublishing: true,
    serving: 'to',
    switchedAt: today(10, 45),
    finishedAt: today(10, 46),
    can: { stop: false, resume: false, cancel: false },
    warnings: [{ code: 'CACHE_REFRESH_FAILED', message: 'Varnish did not refresh; its pages expire by themselves.' }],
  }),
};

const operation = (kind = 'site.move-storage') => ({
  id: 'op_move_2',
  kind,
  site: SITE,
  state: 'queued',
  cancellable: true,
  cancelRequested: false,
  startedAt: today(10, 31),
});

const rpc = (data) => ({ json: { result: { data } } });
const refusal = (error) => ({ status: 409, json: { error: { message: error.message, data: { coreError: error } } } });

/** A start refused because the storage changed since the plan. */
export const START_CHANGED = {
  code: 'STORAGE_CHANGED',
  category: 'conflict',
  message: "The site's storage changed since the plan was made; make the plan again. Nothing was changed.",
};

const body = (route) => JSON.parse(route.request().postData() ?? 'null');

/** What Stop, Resume and Start turn the move into. */
function routeActions(page, state) {
  page.route(/\/api\/rpc\/sites\.moveStorage$/, (route) => {
    state.starts.push(body(route));
    if (state.startError) return route.fulfill(refusal(state.startError));
    const started = view({ pausePublishing: body(route).pausePublishing, objects: { ...base.objects, copied: 0 } });
    state.move = state.startsAs ?? started;
    return route.fulfill(rpc(operation()));
  });
  page.route(/\/api\/rpc\/sites\.stopStorageMove$/, (route) => {
    state.stops.push(body(route));
    state.move = MOVES.stopping;
    return route.fulfill(rpc(state.move));
  });
  return page.route(/\/api\/rpc\/sites\.resumeStorageMove$/, (route) => {
    state.resumes.push(body(route));
    state.move = view({ objects: state.move.objects, bytes: state.move.bytes });
    return route.fulfill(rpc(operation()));
  });
}

/**
 * Answers `sites.storageMove` with the move as it is when the read arrives. While `state.hold` is true the
 * answers wait in `state.held` (each with the move it read) until the test releases them, in any order.
 */
function routeReads(page, state) {
  return page.route(/\/api\/rpc\/sites\.storageMove\?/, (route) => {
    state.reads += 1;
    const answer = rpc({ site: SITE, move: state.move });
    if (!state.hold) return route.fulfill(answer);
    state.held.push({ move: state.move, release: () => route.fulfill(answer) });
  });
}

/**
 * Routes learn's move procedures. `state.plan` (a PLANS key) and `state.move` (a move view or null) pick
 * the answers and may be changed between steps; `starts`, `stops`, `resumes` record the inputs sent,
 * `reads` counts the reads of the move.
 * `state.startsAs` is the move a start leaves (default: running from file 0).
 */
export async function routeMove(page, { plan: planKey = 'copy', move = null, startError = null } = {}) {
  const state = { plan: planKey, move, startError, plans: [], starts: [], stops: [], resumes: [] };
  Object.assign(state, { startsAs: null, hold: false, held: [], reads: 0 });
  await page.route(/\/api\/rpc\/sites\.moveStoragePlan\?/, (route) => {
    state.plans.push(JSON.parse(new URL(route.request().url()).searchParams.get('input')));
    return route.fulfill(rpc(PLANS[state.plan]));
  });
  await routeReads(page, state);
  await routeActions(page, state);
  return state;
}
