// A site with a media catalog whose storage really moves (src/operations/storage-move/run.ts), without the rest of a
// site: two storages, a state folder with its binding and database, and the storage "the site's entry" names. A run can
// be stopped at each phase, and then resumed or cancelled. Every step is the engine's own; only the entry and the
// caches are the test's. Beside it, writes a dead process sent, which land when the test says.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';

import { EPOCH_KEY, entryKey, openSiteCatalog } from '../../dist/catalog/index.js';
import { newCatalogProcess } from '../../dist/catalog/journal/catalog.js';
import { placeOf } from '../../dist/operations/storage-move/bounded-read.js';
import { removeAdded, removeTargetRecord } from '../../dist/operations/storage-move/cancel.js';
import * as runs from '../../dist/operations/storage-move/move-runs.js';
import { openMoveStore } from '../../dist/operations/storage-move/move-store.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { runMove } from '../../dist/operations/storage-move/run.js';
import { restoreTargetRefs } from '../../dist/operations/storage-move/saved-refs.js';
import { restoreState } from '../../dist/sites/binding-rebind.js';
import { stateBindingPath, stateBindingRecord } from '../../dist/sites/binding-records.js';
import { writeStoreBinding } from '../../dist/sites/binding.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { openStore } from '../../dist/store/index.js';
import {
  catalogOf,
  createPicture,
  delegate,
  recordAt,
  request,
  tipOf,
  writeCandidate,
} from '../catalog/journal-helpers.js';
import { newMove } from './storage-move-helpers.js';

const SITE = 'demo';
export const SCOPE = { org: 'default', site: SITE };
const CATALOG = 'catalog/v1/';
/** The refs and pages of the site: what a move copies beside the catalog. */
const FILES = { 'refs/live.json': '{"live":1}', 'blobs/sha256/aa': 'a page' };

class Stopped extends Error {}

const targetOf = ({ endpoint, bucket }) => `${endpoint}/${bucket}`;

/** The requests of the journal in `store` in the order of its chain, each entry once, voids too, openings left out. */
export async function chainOf(store) {
  const found = [];
  let at = await recordAt(store, EPOCH_KEY).then((root) => root && { epoch: root.epoch, seq: root.tip.seq });
  while (at !== null && at.seq > 0) {
    const entry = await recordAt(store, entryKey(at.epoch, at.seq));
    const [change] = entry.changes;
    if (change.op !== 'epoch.open') found.unshift(entry.request.id);
    at = { epoch: change.op === 'epoch.open' ? change.previous : at.epoch, seq: at.seq - 1 };
  }
  return found;
}

/** The bytes of every catalog key a storage holds, by key. */
export async function catalogKeys(config) {
  const found = new Map();
  for await (const page of bucketAdmin(config).list({ prefix: CATALOG })) {
    for (const { key } of page) found.set(key, (await openStore(config).get(key)).body.toString('utf8'));
  }
  return found;
}

export class World {
  /** The requests answered as applied, in the order of their answers: what the journal is to hold, and nothing else. */
  log = [];
  /** Request ids somebody was shown as applied. */
  told = new Set();
  #seen = new Map();
  #operations = 0;

  /** A site on `places[0]`, live, with `pictures` pictures in its catalog. */
  static async make(places, { pictures = 2 } = {}) {
    const world = new World();
    world.places = places;
    world.home = places[0];
    world.root = await mkdtemp(path.join(tmpdir(), 'catalog-move-'));
    world.stateDir = path.join(world.root, 'state');
    world.dbPath = path.join(world.stateDir, 'state.sqlite');
    await mkdir(world.stateDir, { recursive: true });
    const bound = { site: SITE, storageTarget: targetOf(world.home), createdAt: new Date().toISOString() };
    await writeFile(stateBindingPath(world.stateDir), canonicalBytes(stateBindingRecord(bound)));
    const fields = { id: SITE, storageTarget: bound.storageTarget, stateDir: world.stateDir, dbPath: '' };
    const record = { createdAt: bound.createdAt, adopted: false };
    await writeStoreBinding(openStore(world.home), { ...fields, store: world.home }, record);
    for (const [key, text] of Object.entries(FILES)) await openStore(world.home).putCreateOnly(key, Buffer.from(text));
    const server = world.server();
    for (let n = 1; n <= pictures; n += 1) await world.save(`start/${n}`, server);
    await world.requireNothingReplaced();
    return world;
  }

  async close() {
    await rm(this.root, { recursive: true, force: true });
  }

  /** A server started now: its memory of the catalog, and the settings it read as it started, which it keeps. */
  server({ stateDir = this.stateDir } = {}) {
    const { home, dbPath } = this;
    const entryTarget = async () => targetOf(this.home);
    const place = { store: openStore(home), storageTarget: targetOf(home), entryTarget };
    return openSiteCatalog({ ...SCOPE, id: SITE, ...place, stateDir, dbPath }, { process: newCatalogProcess() });
  }

  /** A server whose disk is empty: it has the site's entry, and adopts the storage it names. */
  async serverOnEmptyDisk() {
    const stateDir = await mkdtemp(path.join(this.root, 'empty-'));
    const bound = { site: SITE, storageTarget: targetOf(this.home), createdAt: new Date().toISOString() };
    await writeFile(stateBindingPath(stateDir), canonicalBytes(stateBindingRecord(bound)));
    return this.server({ stateDir });
  }

  async save(name, server) {
    const asked = request([createPicture(SCOPE, name)]);
    await this.send(asked, server);
    return asked;
  }

  /** Sends a request; it is applied, now or by an earlier call. */
  async send(asked, server) {
    const answer = await server.write((writer) => writer.commit(asked));
    assert.equal(answer.result, 'applied');
    if (!this.log.includes(asked.id)) this.log.push(asked.id);
    return answer;
  }

  /** The requests `server` shows as applied; null when it refuses, because the site's storage is or was moved. */
  async observe(server) {
    const seen = await server.read().catch((error) => {
      assert.equal(error.code, 'STORAGE_MOVED');
      return null;
    });
    if (seen === null) return null;
    const { requests } = seen.state;
    const applied = Object.keys(requests).filter((id) => requests[id].result === 'applied');
    for (const id of applied) this.told.add(id);
    return applied.filter((id) => this.log.includes(id)).sort((a, b) => requests[a].seq - requests[b].seq);
  }

  /** Starts a move to `to` and runs it, stopped at the phase `stopAt`; answers whether it ended. */
  async start(to, options = {}) {
    const store = openMoveStore(this.dbPath);
    try {
      const made = await newMove(store.ledger, { site: SITE, ontoPrevious: options.ontoPrevious ?? false });
      if (!options.ontoPrevious) store.db.exec("UPDATE storage_moves SET previous_state = 'removed'");
      const sql = 'UPDATE storage_moves SET from_target = ?, to_target = ? WHERE id = ?';
      store.db.prepare(sql).run(targetOf(this.home), targetOf(to), made.id);
      this.move = { id: made.id, from: this.home, to };
    } finally {
      store.close();
    }
    return this.run(options);
  }

  /** One run of the move, `at` told of each phase before a stop there. */
  async run({ stopAt = null, at = () => {} } = {}) {
    const store = openMoveStore(this.dbPath);
    const { id, from, to } = this.move;
    const operation = `op-${(this.#operations += 1)}`;
    moveTestHooks.atPhase = async (phase) => {
      await at(phase);
      if (phase === stopAt) throw new Stopped(phase);
    };
    try {
      const { state, step } = runs.readRun(store.db, id);
      const going = runs.RUNNING_STATES.includes(state) ? state : 'copying';
      assert.ok(runs.claimRun(store.db, id, { operation, attempt: 0, state: going, step }), 'the run has the move');
      await this.#reconcile(store.db, operation);
      const run = runs.readRun(store.db, id);
      const pass = { retryDelayMs: 1, ownPreviousCopy: run.ontoPrevious };
      const ports = this.#ports(operation, from, to);
      const places = { from: placeOf(from, 'copied'), to: placeOf(to, 'copied') };
      const outcome = await runMove({ store, run, ports, ...places, pass });
      assert.equal(outcome.stopped, false);
      return true;
    } catch (error) {
      const failed = { step: 'copy', code: 'TEST', message: 'test', at: new Date().toISOString(), attempts: 1 };
      runs.endRun(store.db, id, operation, 'failed', failed);
      if (error instanceof Stopped) return false;
      throw error;
    } finally {
      moveTestHooks.atPhase = undefined;
      store.close();
    }
  }

  /** What the site itself says a dead run did beyond its checkpoints (src/core/sites/storage/move-reconcile.ts). */
  async #reconcile(db, operation) {
    if (await this.isFenced()) runs.markRun(db, this.move.id, operation, 'fenced');
    if (this.home === this.move.to) runs.markRun(db, this.move.id, operation, 'committed');
  }

  #ports(operation, from, to) {
    const { stateDir, dbPath } = this;
    return {
      operation,
      site: { ...SCOPE, id: SITE, stateDir, dbPath },
      deployLock: path.join(stateDir, 'deploy.lock'),
      from: placeOf(from, 'copied'),
      to: placeOf(to, 'copied'),
      fromConfig: from,
      toConfig: to,
      shouldStop: () => false,
      progress: () => {},
      commitBoundary: () => 'ok',
      commitEntry: async () => void (this.home = to),
      settingsFollow: async () => true,
      refreshCaches: async () => [],
      log: () => {},
    };
  }

  /** Whether the state is bound to other storage than the entry names, or the move is past that. */
  async isFenced() {
    const record = await recordAtFile(stateBindingPath(this.stateDir));
    return record.storage_target === targetOf(this.move.to);
  }

  /** Cancels the move as src/core/sites/storage/cancel-handler.ts does, its waits left out. */
  async cancel() {
    const store = openMoveStore(this.dbPath);
    const { id, from, to } = this.move;
    const run = runs.readRun(store.db, id);
    try {
      const back = { from: targetOf(from), to: targetOf(to) };
      await restoreState({ id: SITE, stateDir: this.stateDir }, back, `move-${id}`);
      const place = placeOf(to);
      if (run.ontoPrevious) await restoreTargetRefs(store.db, id, place, () => {});
      await removeAdded(store.db, id, place, () => {});
      const target = { site: SITE, storageTarget: targetOf(to), config: to, createdFolder: false };
      if (!run.ontoPrevious) await removeTargetRecord(target, place, () => {});
      store.db.prepare("UPDATE storage_moves SET state = 'cancelled' WHERE id = ?").run(id);
      runs.forgetObjects(store.db, id);
    } finally {
      store.close();
    }
  }

  /** The codes of the move's warnings. */
  warnings() {
    const store = openMoveStore(this.dbPath);
    try {
      return runs.readRun(store.db, this.move.id).warnings.map(({ code }) => code);
    } finally {
      store.close();
    }
  }

  /** No storage ever loses or changes a key of the catalog but the root. */
  async requireNothingReplaced() {
    for (const config of this.places) {
      const [before, now] = [this.#seen.get(config) ?? new Map(), await catalogKeys(config)];
      for (const [key, bytes] of before) {
        if (key !== EPOCH_KEY) assert.equal(now.get(key), bytes, `${key} of ${config.bucket}`);
      }
      this.#seen.set(config, now);
    }
  }

  /** The journal holds every change that was answered, in that order, once, nothing else, and all that was shown. */
  async requireWhole() {
    assert.deepEqual(await chainOf(openStore(this.home)), this.log);
    assert.deepEqual(await this.observe(this.server()), this.log, 'a server started now');
    assert.deepEqual(await this.observe(await this.serverOnEmptyDisk()), this.log, 'a server with an empty disk');
    const { requests } = (await this.server().read()).state;
    for (const id of this.told) assert.equal(requests[id]?.result, 'applied', `${id} was shown as applied`);
    await this.requireNothingReplaced();
  }
}

async function recordAtFile(file) {
  const { readFile } = await import('node:fs/promises');
  return JSON.parse(await readFile(file, 'utf8'));
}

/** The entry the next writer of `store` would send for `asked`, unsent. */
async function entryFor(store, asked) {
  let sent;
  const putCreateOnly = async (key, bytes) => {
    sent = { key, bytes };
    return { status: 'created' };
  };
  const { changes, id, by } = asked;
  await writeCandidate({ ...delegate(store), putCreateOnly }, SCOPE, changes, { id, by });
  return sent;
}

/**
 * Writes of a commit a process sent to `config` before it died: each answers `land`, which applies the last of them.
 * `asked` is the request of that commit.
 */
export const HELD_WRITES = {
  /** The entry left, and has not arrived. */
  entry: async (config, asked) => {
    const store = openStore(config);
    const { key, bytes } = await entryFor(store, asked);
    return () => store.putCreateOnly(key, bytes, 'application/json');
  },
  /** The entry is stored, and the root that commits it has not arrived. */
  root: async (config, asked) => {
    const store = openStore(config);
    const { root } = await tipOf(store);
    const { token } = await store.get(EPOCH_KEY);
    const { key, bytes } = await entryFor(store, asked);
    assert.equal((await store.putCreateOnly(key, bytes, 'application/json')).status, 'created');
    assert.equal(key, entryKey(root.epoch, root.tip.seq + 1));
    const tip = { seq: root.tip.seq + 1, entry: digestBytes(bytes) };
    const next = canonicalBytes({ ...root, generation: root.generation + 1, tip });
    return () => store.putIfMatch(EPOCH_KEY, next, token, 'application/json');
  },
};
