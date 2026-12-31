// A scenario of the catalog journal for the row and schedule tests: one store with injected faults over a memory
// store, a scope, processes (catalogs with their own state) and the committed history a scenario starts from.
import assert from 'node:assert/strict';

import { canonicalBytes } from '@foliwake/versioned-repository/canonical';

import { EPOCH_KEY, GENESIS_KEY, entryKey, payloadOf } from '../../dist/catalog/index.js';
import { newCatalogProcess, openCatalog } from '../../dist/catalog/journal/catalog.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { as, faultStore } from './fault-store.js';
import { addPicture, createPicture, freshScope, recordAt, request } from './journal-helpers.js';

/** Budgets that keep a scenario short: a commit gives up within about a second. */
export const QUICK = { commitMs: 1_200, reserveMs: 300, readinessMs: 1_200, backoffMs: 1, backoffMaxMs: 5 };

export const ROOT = /(^|\/)catalog\/v1\/epoch\.json$/;
export const GENESIS = /(^|\/)catalog\/v1\/genesis\.json$/;
export const ENTRY = /(^|\/)catalog\/v1\/journal\/ep_[0-9a-hjkmnp-tv-z]{20}\/\d{12}\.json$/;

/** The entry key of `seq` under any epoch. */
export const entryAt = (seq) =>
  new RegExp(`(^|/)catalog/v1/journal/ep_[0-9a-hjkmnp-tv-z]{20}/${String(seq).padStart(12, '0')}\\.json$`);

let invocations = 0;

export class Scenario {
  constructor() {
    this.scope = freshScope();
    this.base = createMemoryStore();
    this.store = faultStore({ base: this.base });
    this.rules = this.store.rules;
  }

  /** A process: a catalog over the fault store, in a process of its own. */
  process(budgets = QUICK, internals = {}) {
    const options = { store: this.store, scope: this.scope, budgets };
    const { phase: onPhase, clock } = this.store;
    return openCatalog(options, { process: newCatalogProcess(), onPhase, clock, ...internals });
  }

  /** A process over the plain store, outside every fault and every log. */
  clean() {
    return openCatalog({ store: this.base, scope: this.scope }, { process: newCatalogProcess() });
  }

  /** Adds fault rules, first match first. */
  fault(...rules) {
    this.rules.push(...rules);
    return this;
  }

  /** A journal with one picture (entries 1 and 2), committed past the faults; its item id. */
  async withPicture(path = 'scene/a') {
    const create = createPicture(this.scope, path);
    assert.equal((await this.clean().commit(request([create]))).result, 'applied');
    this.item = create.item;
    return create.item;
  }

  /** Commits a request through `catalog` as one logged invocation: the answer or the error, and when it was queued. */
  async commit(catalog, value, name = `c${++invocations}`) {
    const logical = { id: value.id, payload: payloadOf(value.changes) };
    const answered = as(name, logical, () => catalog.commit(value));
    const queuedByMs = this.store.time();
    try {
      return { name, queuedByMs, answer: await answered };
    } catch (error) {
      if (error?.code === undefined) throw error;
      return { name, queuedByMs, error };
    }
  }

  /** A request adding a version to the picture at `rev`. */
  version(rev, n = 2) {
    return request([addPicture(this.item, rev, n)]);
  }

  /** The status of `value` through `catalog`, as one logged invocation. */
  async status(catalog, value, name = `s${++invocations}`) {
    const logical = { id: value.id, payload: payloadOf(value.changes) };
    return { name, status: await as(name, logical, () => catalog.status(logical.id, logical.payload)) };
  }

  /** The calls of the log: of one invocation, or all. */
  calls(name) {
    return this.store.log.filter((call) => name === undefined || call.invocation === name);
  }

  async root() {
    return recordAt(this.base, EPOCH_KEY);
  }

  async genesis() {
    return recordAt(this.base, GENESIS_KEY);
  }

  /** Writes `record` at `key` of the plain store, create-only (a writer's leftover, or damage). */
  async put(key, record) {
    const bytes = typeof record === 'string' ? Buffer.from(record) : canonicalBytes(record);
    assert.equal((await this.base.putCreateOnly(key, bytes)).status, 'created', key);
  }

  /** Replaces the root of the plain store with `record`. */
  async replaceRoot(record) {
    const found = await this.base.get(EPOCH_KEY);
    const bytes = typeof record === 'string' ? Buffer.from(record) : canonicalBytes(record);
    assert.equal((await this.base.putIfMatch(EPOCH_KEY, bytes, found.token)).status, 'ok');
  }

  /** The key of entry `seq` of the current epoch. */
  async keyOf(seq) {
    return entryKey((await this.root()).epoch, seq);
  }
}

/** Asserts an error answer: its code and, when given, `submitted`. */
export function assertError(outcome, code, submitted) {
  assert.ok(outcome.error, `expected ${code}, got ${JSON.stringify(outcome.answer)}`);
  assert.equal(outcome.error.code, code, `${outcome.error.message} ${outcome.error.details?.found ?? ''}`);
  if (submitted !== undefined) assert.equal(outcome.error.details.submitted, submitted, 'submitted');
}
