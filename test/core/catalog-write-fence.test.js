// The write fence of the media catalog (src/catalog/site-catalog.ts): a commit and the switch of a storage move, in
// both orders and at each point where they can meet. One table: where the move is when the write comes, what the write
// does there, and what must hold after both. Whatever the order, exactly one storage holds the site's catalog, it is
// the storage the site uses, and the request sent again with its id is applied there once.
// Real moves of real sites: `a` on a local folder, `b` on the local SeaweedFS.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { EPOCH_KEY, GENESIS_KEY } from '../../dist/catalog/index.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { createPicture, recordAt, request } from '../catalog/journal-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { catalogSiteOf, freshCatalog, heldWrite, scopeOf } from './catalog-write-site.js';
import {
  finished,
  freshBucket,
  s3Config,
  s3Target,
  seaweed,
  skipStore,
  startMove,
  twoLiveSites,
  withCore,
} from './storage-move-site.js';

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'catalog-write-child.mjs');
/** Budgets of a commit whose store does not answer: it gives up after a second. */
const SHORT = { commitMs: 1200, reserveMs: 200 };

const commit = (site, asked, internals) => freshCatalog(site, internals).write((writer) => writer.commit(asked));
const codeOf = (work) =>
  work.then(
    (answer) => answer.result,
    (error) => error.code,
  );

/** A process that is killed at its write of genesis, inside its lease. */
function killedWriter({ file, id, asked }, when) {
  return new Promise((resolve, reject) => {
    const args = [CHILD, file, id, JSON.stringify(asked), when];
    execFile(process.execPath, args, { timeout: 60_000 }, (error, stdout, stderr) => {
      if (error?.signal === 'SIGKILL') resolve('killed');
      else reject(new Error(`the writer was not killed: ${stdout}${stderr}`));
    });
  });
}

/** Holds a write of the bootstrap back past the commit's deadline; `run.held.land()` applies it later. */
async function unanswered(run, key) {
  run.held = heldWrite(run.old, key);
  return codeOf(commit(run.held.site, run.asked, { budgets: SHORT }));
}

/** A commit that holds the lease while the switch waits for it. */
async function slow(run) {
  const held = heldWrite(run.old, GENESIS_KEY);
  const answer = codeOf(commit(held.site, run.asked));
  await held.reached;
  setTimeout(() => held.land(), 1500);
  return { answer };
}

/** A commit that finds the lease taken by the switch; the hook goes on without it. */
const waiting = (run) => ({ answer: codeOf(commit(run.old, run.asked)) });

/** What a work fails with while a call of its writer still runs. */
class Left extends Error {}

/** The ways a work ends while its commit still runs. */
const ESCAPES = {
  'does not await its commit': async (writer, { asked }) => {
    void writer.commit(asked);
  },
  'fails before it awaits its commit': async (writer, { asked }) => {
    void writer.commit(asked);
    throw new Left();
  },
  'gives its commit less time than it takes': (writer, { asked }) =>
    Promise.race([writer.commit(asked), new Promise((_resolve, reject) => setTimeout(() => reject(new Left()), 50))]),
  'runs its commit beside work that fails': (writer, { asked }) =>
    Promise.all([writer.commit(asked), Promise.reject(new Left())]),
  'leaves a second commit in the queue': async (writer, { asked, first }) => {
    void writer.commit(asked);
    void writer.commit(first);
  },
};

/** A work that ends by `escape` while the store holds its genesis back; the switch comes meanwhile. */
const escaping = (escape) => async (run) => {
  const held = heldWrite(run.old, GENESIS_KEY);
  const second = request([createPicture(scopeOf(run.old), 'maneuvers/second')]);
  if (escape === ESCAPES['leaves a second commit in the queue']) run.first = second;
  const work = freshCatalog(held.site).write((writer) => escape(writer, run));
  const answer = work.then(
    () => 'ended',
    (error) => (error instanceof Left ? 'ended' : error.code),
  );
  await held.reached;
  setTimeout(() => held.land(), 5000);
  return { answer };
};

/**
 * `at`: what happens when the move reaches a phase, each answering what the write under test gave (a promise in
 * `{answer}` is one the move does not wait for). `answer`: what the write must give. `move`: how the run ends.
 */
const ROWS = [
  {
    name: 'the write ends before the switch',
    at: { converged: (run) => codeOf(commit(run.old, run.asked)) },
    answer: 'applied',
    move: 'failed',
  },
  { name: 'the switch waits for the write', at: { converged: slow }, answer: 'applied', move: 'failed' },
  { name: 'the write comes after the last pass', at: { final: waiting }, answer: 'STORAGE_MOVED', move: 'succeeded' },
  { name: 'the write comes after the fence', at: { fenced: waiting }, answer: 'STORAGE_MOVED', move: 'succeeded' },
  {
    name: 'the write comes after the entry was committed',
    at: { 'entry-committed': waiting },
    answer: 'STORAGE_MOVED',
    move: 'succeeded',
  },
  {
    name: 'the move stops after its fence, and the write comes before its resume',
    at: {
      rebound: () => {
        throw new Error('test: the run fails after its fence');
      },
    },
    stopped: (run) => codeOf(commit(run.old, run.asked)),
    answer: 'STORAGE_MOVED',
    move: 'failed',
    resumed: true,
  },
  {
    name: 'a stale process writes after the whole move',
    at: {},
    stopped: (run) => codeOf(commit(run.old, run.asked)),
    answer: 'STORAGE_MOVED',
    move: 'succeeded',
  },
  {
    name: 'genesis was sent before the switch and lands after it, beside a new catalog',
    at: {
      converged: (run) => unanswered(run, GENESIS_KEY),
      sweeping: async (run) => {
        run.first = request([createPicture(scopeOf(run.old), 'first/on-the-new-storage')]);
        assert.equal((await commit(await catalogSiteOf(run.file, run.id), run.first)).result, 'applied');
        assert.equal((await run.held.land()).status, 'created', 'genesis landed in the old storage');
      },
    },
    answer: 'CATALOG_BUSY',
    move: 'succeeded',
  },
  {
    name: 'the root was sent before the switch and lands after it',
    at: { converged: (run) => unanswered(run, EPOCH_KEY) },
    stopped: (run) => run.held.land().then(() => undefined),
    answer: 'CATALOG_BUSY',
    move: 'failed',
  },
  {
    name: 'the writer is killed before it sends genesis, holding the lease',
    at: { converged: (run) => killedWriter(run, 'before') },
    answer: 'killed',
    move: 'succeeded',
  },
  {
    name: 'the writer is killed after genesis is stored, holding the lease',
    at: { converged: (run) => killedWriter(run, 'after') },
    answer: 'killed',
    move: 'failed',
  },
  ...Object.entries(ESCAPES).map(([name, escape]) => ({
    name: `the work of the write ${name}`,
    at: { converged: escaping(escape) },
    answer: 'ended',
    move: 'failed',
  })),
];

const made = [];
const fixtures = [];

/** Runs what the row does at `phase`, once. */
async function act(run, row, phase) {
  if (row.at[phase] === undefined || run.done.has(phase)) return;
  run.done.add(phase);
  const got = await row.at[phase](run);
  if (got !== undefined) run.answer = got.answer ?? got;
}

/**
 * The old storage as the run lists it: its first listing after the switch was committed is the sweep's, the one
 * moment after the locks are given back and before late objects are copied (`sweeping`, a phase of these tests).
 */
function sweepSeen(from, run, row) {
  const { admin } = from;
  async function* list(...args) {
    if (run.isCommitted) await act(run, row, 'sweeping');
    yield* admin.list(...args);
  }
  const own = (name) => (typeof admin[name] === 'function' ? admin[name].bind(admin) : admin[name]);
  return { ...from, admin: new Proxy(admin, { get: (_target, name) => (name === 'list' ? list : own(name)) }) };
}

/** Runs the move of the row with the row's writes at its phases; answers the operation. */
async function raced(run, row, target) {
  moveTestHooks.places = (from, to) => [sweepSeen(from, run, row), to];
  moveTestHooks.atPhase = async (phase) => {
    await act(run, row, phase);
    if (phase === 'committed') run.isCommitted = true;
  };
  try {
    return await withCore(run.file, async (core) => finished(core, await startMove(core, run.id, target)));
  } finally {
    moveTestHooks.atPhase = undefined;
    moveTestHooks.places = undefined;
  }
}

async function resume({ file, id }) {
  return withCore(file, async (core) => {
    const { move } = await core.sites.storageMove({ site: id });
    return finished(core, await core.sites.resumeStorageMove({ site: id, move: move.id }));
  });
}

/** The site's catalog now, replayed by a process that knows nothing, from the storage its settings name. */
async function requireOneCatalog(run, moved, newStore) {
  const now = await catalogSiteOf(run.file, run.id);
  assert.equal(now.storageTarget !== run.old.storageTarget, moved, 'which storage the site uses');
  const asked = [run.asked, ...(run.first ? [run.first] : [])];
  for (const again of [run.asked, run.asked]) assert.equal((await commit(now, again)).result, 'applied');
  const { state } = await freshCatalog(now).read();
  for (const { id } of asked) assert.equal(state.requests[id].result, 'applied');
  const paths = Object.values(state.items).map((item) => item.path);
  assert.deepEqual(paths.sort(), asked.map(({ changes }) => changes[0].path).sort(), 'each request applied once');
  const other = moved ? run.old.store : newStore;
  assert.equal(await recordAt(other, EPOCH_KEY).catch(() => null), null, 'the other storage has no journal');
}

describe('a catalog write and the switch of a storage move', { skip: skipStore, timeout: 1_500_000 }, () => {
  before(async () => {
    for (let n = 0; n < Math.ceil(ROWS.length / 2); n += 1) fixtures.push(await twoLiveSites(made));
  });
  after(async () => {
    closeLocalStores();
    closeSiteStores();
    for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    for (const fixture of fixtures) await fixture.project.cleanup();
  });

  for (const [index, row] of ROWS.entries()) {
    test(row.name, { timeout: 240_000 }, async () => {
      const { file } = fixtures[index >> 1].project;
      const id = index % 2 === 0 ? 'a' : 'b';
      const old = await catalogSiteOf(file, id);
      const asked = request([createPicture(scopeOf(old), 'maneuvers/left-arm')]);
      const run = { file, id, old, asked, done: new Set(), answer: undefined };
      const target = s3Target(await freshBucket(made));
      const operation = await raced(run, row, target);
      assert.equal(operation.state, row.move, JSON.stringify(operation.error));
      const late = await row.stopped?.(run);
      assert.equal(late ?? (await run.answer), row.answer);
      if (row.resumed) assert.equal((await resume(run)).state, 'succeeded');
      const moved = row.move === 'succeeded' || row.resumed === true;
      if (!moved) assert.match(JSON.stringify(operation.error), /STORAGE_MOVE_CATALOG/);
      await requireOneCatalog(run, moved, openStore(s3Config(target.bucket)));
    });
  }
});
