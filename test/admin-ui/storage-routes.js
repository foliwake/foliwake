// Synthetic answers of core's storage procedures for the dashboard's browser tests (and screenshots): the
// summary of `learn` for each kind and detail level, and every outcome of a connection check, as
// src/core/sites/storage/schemas.ts shapes them. Installed with Playwright routes on top of the fixture
// API. Key variables are names only; SENTINEL stands for a key value, which no answer may carry.
export const SENTINEL = 'SENTINEL-STORAGE-KEY-VALUE-41d2';
const SITE = 'learn';
const ACCOUNT = '4b1d9c07a2e5f86d31c0b9e7d4a2f1e9';

function today(hh, mm) {
  const date = new Date();
  date.setHours(hh, mm, 0, 0);
  return date.toISOString();
}

const usage = { objects: 3912, bytes: 2_400_000_000, truncated: false, countedAt: today(10, 20) };
const lastCheck = { at: today(10, 20), read: true, write: true, by: 'manual' };
const keys = (keyIdEnv, secretEnv) => ({ keyIdEnv, secretEnv, keys: { keyId: 'set', secret: 'set' } });
const shared = { site: SITE, details: 'shown', usage, lastCheck, previous: null, canMove: true };

/** The old copy a move from this server's disk to R2 kept (`previous`), as the owner sees it. */
export const OLD_COPY = {
  move: 'sm_0123456789abcdef0123456789abcdef',
  kind: 'local',
  state: 'kept',
  folder: '/data/storage/foliwake-default-learn',
  objects: 3912,
  bytes: 2_400_000_000,
  asOf: today(10, 45),
  keys: null,
};

/** The owner's summary of each kind; `member` is an organisation admin's (details hidden). */
export const SUMMARIES = {
  local: {
    ...shared,
    kind: 'local',
    folder: '/data/storage/foliwake-default-learn',
    keys: null,
    freeBytes: 38_000_000_000,
  },
  r2: {
    ...shared,
    kind: 'r2',
    endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
    bucket: 'foliwake-learn',
    region: 'auto',
    accountId: ACCOUNT,
    ...keys('LEARN_R2_KEY_ID', 'LEARN_R2_SECRET'),
  },
  s3: {
    ...shared,
    kind: 's3',
    endpoint: 'https://s3.eu-west-1.amazonaws.com',
    bucket: 'foliwake-learn',
    region: 'eu-west-1',
    ...keys('LEARN_S3_KEY_ID', 'LEARN_S3_SECRET'),
  },
  other: {
    ...shared,
    kind: 'other',
    endpoint: 'https://s3.hel1.storage.example.net',
    bucket: 'foliwake-learn',
    region: 'us-east-1',
    ...keys('LEARN_S3_KEY_ID', 'LEARN_S3_SECRET'),
    keys: { keyId: 'set', secret: 'missing' },
    usage: null,
    lastCheck: null,
  },
  member: {
    site: SITE,
    kind: 'r2',
    details: 'hidden',
    keys: null,
    usage,
    lastCheck,
    previous: null,
    canMove: false,
    moveUnavailable: { code: 'INSTALLATION_REQUIRED', category: 'forbidden', message: 'Only the owner may move.' },
  },
  /** After a move from this server's disk to R2: the old copy is kept, the last check is the move's. */
  moved: {
    ...shared,
    previous: OLD_COPY,
    kind: 'r2',
    endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
    bucket: 'foliwake-learn2',
    region: 'auto',
    accountId: ACCOUNT,
    ...keys('LEARN2_R2_KEY_ID', 'LEARN2_R2_SECRET'),
    lastCheck: { at: today(10, 46), read: true, write: true, by: 'move' },
    canMove: false,
    moveUnavailable: {
      code: 'STORAGE_PREVIOUS_KEPT',
      category: 'refused',
      message:
        "The old copy from this site's last storage move is kept. Remove the old copy, or move back to it, " +
        'before moving the site again. Nothing was changed.',
    },
  },
  inFile: {
    ...shared,
    kind: 'local',
    folder: '/data/storage/foliwake-default-learn',
    keys: null,
    canMove: false,
    moveUnavailable: {
      code: 'SITES_IN_FILE',
      category: 'refused',
      message:
        'The sites of this server are listed in its configuration file, so running services would not follow a move.',
    },
  },
};

const moved = SUMMARIES.moved;
const r2Copy = { kind: 'r2', bucket: 'foliwake-learn2', keys: { keyId: 'set', secret: 'set' } };
Object.assign(SUMMARIES, {
  /** The old copy is being removed. */
  movedRemoving: { ...moved, previous: { ...OLD_COPY, state: 'removing' } },
  /** After the old copy was removed: nothing kept, the site may move again. */
  movedRemoved: { ...moved, previous: null, canMove: true, moveUnavailable: undefined },
  /** After a move back onto this server's disk: the R2 bucket is the old copy now, one of its keys is not set. */
  movedBack: {
    ...SUMMARIES.local,
    previous: { ...OLD_COPY, ...r2Copy, folder: undefined, keys: { keyId: 'set', secret: 'missing' } },
    canMove: false,
    moveUnavailable: moved.moveUnavailable,
  },
  /** An organisation admin after the move: the old copy's kind and size only. */
  memberMoved: { ...SUMMARIES.member, previous: { ...OLD_COPY, folder: undefined } },
});

const ok = (id, message) => ({ id, ok: true, message });
const skipped = (id) => ({ id, ok: null });
const PASS_STEPS = [
  ok('env', 'The key variables are set on this server (their values are never shown).'),
  ok('reach', 'The bucket answers.'),
  ok('list', 'The key may list the bucket.'),
  ok('empty', 'The bucket is empty.'),
  ok('write', 'The key may write a test file.'),
  ok('read', 'The test file reads back unchanged.'),
  ok('conditional', 'The storage supports the safe writes publishing needs.'),
  ok('delete', 'The key may delete files; the test files are gone.'),
];
const target = { endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`, region: 'auto', ownCopy: false };
const answer = (fields) => ({
  kind: 'r2',
  checkedAt: today(10, 31),
  checkedWith: 'LEARN2_R2_KEY_ID',
  ...target,
  ...fields,
});
const failAt = (id, step) => PASS_STEPS.map((s) => (s.id === id ? { id, ...step } : s));
const after = (steps, id) => steps.map((s, i) => (i > steps.findIndex((x) => x.id === id) ? skipped(s.id) : s));

/** Every outcome of `sites.checkStorageTarget` (an R2 target), or a refusal `{ error }`. */
export const CHECKS = {
  pass: answer({ ok: true, steps: PASS_STEPS }),
  denied: answer({
    ok: false,
    steps: failAt('delete', {
      ok: false,
      message: 'The key may not delete files. A move needs it to clean up after a cancel.',
      provider: { status: 403, code: 'AccessDenied' },
    }),
    leftover: ['_probe/admin-7f3c/check.txt'],
  }),
  missing: answer({
    ok: false,
    steps: after(
      [
        { id: 'env', ok: false, variable: 'secretEnv', code: 'STORAGE_KEYS_MISSING', message: 'Not set.' },
        ...PASS_STEPS.slice(1),
      ],
      'env',
    ),
  }),
  notEmpty: answer({
    ok: false,
    steps: after(
      failAt('empty', {
        ok: false,
        code: 'STORAGE_TARGET_NOT_EMPTY',
        message: 'The bucket already holds files. Choose an empty bucket.',
      }),
      'empty',
    ),
  }),
  foreign: answer({
    ok: false,
    steps: after(
      failAt('empty', {
        ok: false,
        code: 'STORAGE_TARGET_FOREIGN',
        message: 'The bucket holds another Foliwake site.',
      }),
      'empty',
    ),
  }),
  badKey: answer({
    ok: false,
    steps: after(failAt('reach', { ok: false, provider: { status: 403, code: 'InvalidAccessKeyId' } }), 'reach'),
  }),
  invalid: {
    error: {
      code: 'STORAGE_TARGET_INVALID',
      category: 'invalid',
      message: 'The new storage is not valid; the fields say what is wrong. Nothing was changed.',
      fields: [{ path: 'target.keyIdEnv', message: 'cannot name this variable' }],
    },
  },
  localNoSpace: {
    ok: false,
    kind: 'local',
    steps: [
      ok('env', 'Storage on this server needs no keys.'),
      ok('reach', 'The storage folder is made on this server when the move starts.'),
      {
        id: 'space',
        ok: false,
        code: 'STORAGE_TARGET_NO_SPACE',
        message: 'There is not enough free disk space: a move needs about 1.2 times the size of the site.',
      },
    ],
    endpoint: null,
    region: null,
    ownCopy: false,
    free: 1_000_000_000,
    needed: 2_400_000_000,
    checkedAt: today(10, 31),
    checkedWith: null,
  },
  same: {
    error: { code: 'STORAGE_TARGET_SAME', message: 'The site already uses this storage. Choose other storage.' },
  },
  localPass: {
    ok: true,
    kind: 'local',
    steps: [
      ok('env', 'Storage on this server needs no keys.'),
      ok('reach', 'The storage folder is made on this server when the move starts.'),
      skipped('write'),
      ok('space', 'There is enough free disk space.'),
    ],
    endpoint: null,
    region: null,
    ownCopy: false,
    free: 38_000_000_000,
    needed: 2_400_000_000,
    checkedAt: today(10, 31),
    checkedWith: null,
  },
};

const rpc = (data) => ({ json: { result: { data } } });
const refusal = (error) => ({ status: 409, json: { error: { message: error.message, data: { coreError: error } } } });

/**
 * Routes `learn`'s storage procedures. `state.summary` and `state.check` pick the answers and may be
 * changed between steps; `state.calls` records the check inputs (to prove names, not values, are sent).
 */
export async function routeStorage(page, { summary = 'r2', check = 'pass' } = {}) {
  const state = { summary, check, calls: [], checkNow: 0 };
  await page.route(/\/api\/rpc\/sites\.storageSummary\?/, (route) => route.fulfill(rpc(SUMMARIES[state.summary])));
  await page.route(/\/api\/rpc\/sites\.checkStorageTarget$/, (route) => {
    state.calls.push(JSON.parse(route.request().postData() ?? 'null'));
    const outcome = CHECKS[state.check];
    return route.fulfill(outcome.error ? refusal(outcome.error) : rpc(outcome));
  });
  await page.route(/\/api\/rpc\/sites\.checkStorage$/, (route) => {
    state.checkNow += 1;
    const steps = PASS_STEPS.filter((s) => s.id !== 'empty');
    return route.fulfill(
      rpc({ ok: true, kind: SUMMARIES[state.summary].kind, steps, usage, checkedAt: today(10, 40) }),
    );
  });
  return state;
}
