// The history oracle (docs/contracts/media-catalog.md §3.4) over seeded random runs: several processes commit, read
// and ask for statuses on one store that loses replies, refuses calls and delays writes, as the store contract allows.
// Every answer is checked against what the log shows: committed answers are first records that stay in the chain,
// `submitted` speaks truly for its invocation, and statuses and reads agree with what they observed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { newItemId, newRequestId, payloadOf, requestTime } from '../../dist/catalog/index.js';
import { newCatalogProcess, openCatalog } from '../../dist/catalog/journal/catalog.js';
import { as, faultStore } from './fault-store.js';
import { BY, createPicture, freshScope } from './journal-helpers.js';
import { checkHealthyRun, checkRead, checkStatus } from './oracle.js';

const T = { timeout: 240_000 };
const SEEDS = 24;
const PROCESSES = 3;
const REQUESTS = 10;
const BUDGETS = { commitMs: 900, reserveMs: 250, readinessMs: 900, backoffMs: 2, backoffMaxMs: 20 };
/** A margin under each deadline: a read that ended later may have been the last one sent before it. */
const MARGIN_MS = 50;

/**
 * The deadlines of a commit started at `started`, with the margin: its ordinary work, readiness included, ends by the
 * first; its reconciliation by the last, and it starts no earlier than `reconcilesAtMs`, which has no margin.
 */
function deadlinesFrom(started) {
  const ordinary = Math.min(BUDGETS.commitMs - BUDGETS.reserveMs, BUDGETS.readinessMs);
  const reconcilesAtMs = started + ordinary;
  const absoluteAtMs = started + BUDGETS.commitMs - MARGIN_MS;
  return { ordinaryAtMs: reconcilesAtMs - MARGIN_MS, reconcilesAtMs, absoluteAtMs };
}

/** A small seeded generator (mulberry32): one run per seed, the same each time. */
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Faults a healthy store may show: each call takes one with a chance, `rate` times the base one. */
function healthyRules(rng, rate) {
  const chance = (p) => () => rng() < p * rate;
  return [
    { op: 'putCreateOnly', fault: 'ambiguous-after', key: chance(0.08), times: Infinity },
    { op: 'putCreateOnly', fault: 'ambiguous-before', key: chance(0.05), times: Infinity },
    { op: 'putCreateOnly', fault: 'unavailable', key: chance(0.05), times: Infinity },
    { op: 'putIfMatch', fault: 'ambiguous-after', key: chance(0.08), times: Infinity },
    { op: 'putIfMatch', fault: 'ambiguous-before', key: chance(0.05), times: Infinity },
    { op: 'putIfMatch', fault: 'unavailable', key: chance(0.05), times: Infinity },
    { op: 'putIfMatch', fault: 'hang', landAfterMs: 30, key: chance(0.01), times: Infinity },
    { op: 'putCreateOnly', fault: 'hang', landAfterMs: 30, key: chance(0.01), times: Infinity },
    { op: 'get', fault: 'unavailable', key: chance(0.04), times: Infinity },
  ];
}

/** The requests of a run: new pictures, edits of them at guessed revisions, resends, and ids given two payloads. */
function workload(rng, scope) {
  const items = [];
  const requests = [];
  for (let n = 0; n < PROCESSES * REQUESTS; n += 1) {
    const at = requestTime(new Date());
    const roll = rng();
    if (roll < 0.15 && requests.length > 0) {
      requests.push(requests[Math.floor(rng() * requests.length)]);
      continue;
    }
    if (roll < 0.25 && requests.length > 0) {
      const { id } = requests[Math.floor(rng() * requests.length)];
      requests.push({ id, by: BY, changes: [createPicture(scope, `twin/${n}`, n)] });
      continue;
    }
    if (roll < 0.6 && items.length > 0) {
      const item = items[Math.floor(rng() * items.length)];
      const edit = { op: 'item.edit', item, expect: { rev: 1 + Math.floor(rng() * 3) }, set: { title: `t${n}` } };
      requests.push({ id: newRequestId(at), by: BY, changes: [edit] });
      continue;
    }
    const create = { ...createPicture(scope, `run/p${n}`, n), item: newItemId(scope) };
    items.push(create.item);
    requests.push({ id: newRequestId(at), by: BY, changes: [create] });
  }
  return requests;
}

const logical = (request) => ({ id: request.id, payload: payloadOf(request.changes) });

/** One process: its requests in turn, each a commit, sometimes followed by a status or a read. */
async function runProcess(store, scope, rng, p, requests, record) {
  const catalog = openCatalog({ store, scope, budgets: BUDGETS }, { process: newCatalogProcess() });
  for (const [n, request] of requests.entries()) {
    const invocation = `p${p}-c${n}`;
    const asked = { ...logical(request), changes: request.changes, by: request.by };
    const started = { startedAt: store.mark(), ...deadlinesFrom(performance.now()) };
    const outcome = { invocation, process: `p${p}`, request: asked, ...started };
    try {
      outcome.answer = await as(invocation, outcome.request, () => catalog.commit(request));
    } catch (error) {
      if (!error?.code) throw error;
      outcome.error = error;
    }
    outcome.deliveredAt = store.mark();
    record.commits.push(outcome);
    const of = (kind) => ({ invocation: `p${p}-${kind}${n}`, process: `p${p}` });
    if (rng() < 0.3) await askStatus(store, catalog, of('s'), outcome.request, record);
    if (rng() < 0.2) await readOnce(store, catalog, of('r'), record);
  }
}

/**
 * A status of `request` as one invocation of a process; what it authenticated its process holds after it, also when
 * the status failed after its replay (the history keeps failed statuses for that).
 */
async function askStatus(store, catalog, { invocation, process }, request, record) {
  const op = { kind: 'status', invocation, process, request, startedAt: store.mark() };
  try {
    op.status = await as(invocation, request, () => catalog.status(request.id, request.payload));
  } catch (error) {
    assert.ok(['STORE_UNAVAILABLE'].includes(error?.code), `${invocation}: ${error?.code} ${error?.message}`);
    op.error = error;
  }
  op.deliveredAt = store.mark();
  (op.error ? record.failed : record.statuses).push(op);
}

/** A read as one invocation of a process; the state it read its process holds after it. Failed reads are kept. */
async function readOnce(store, catalog, { invocation, process }, record) {
  const op = { kind: 'read', invocation, process, request: null, startedAt: store.mark() };
  try {
    op.read = await as(invocation, null, () => catalog.read());
  } catch (error) {
    assert.equal(error?.code, 'STORE_UNAVAILABLE', error?.message);
    op.error = error;
  }
  op.deliveredAt = store.mark();
  (op.error ? record.failed : record.reads).push(op);
}

for (let seed = 1; seed <= SEEDS; seed += 1) {
  const rate = seed > SEEDS * 0.6 ? 3 : 1;
  test(`history oracle, healthy store, seed ${seed}, fault rate x${rate}`, T, async () => {
    const rng = random(seed);
    const scope = freshScope();
    const store = faultStore({ rules: healthyRules(rng, rate) });
    const requests = workload(rng, scope);
    const record = { commits: [], statuses: [], reads: [], failed: [] };
    const shares = Array.from({ length: PROCESSES }, (_, p) => requests.filter((_, n) => n % PROCESSES === p));
    await Promise.all(shares.map((share, p) => runProcess(store, scope, rng, p, share, record)));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const others = [...record.reads, ...record.statuses, ...record.failed];
    const oracle = checkHealthyRun(store, scope, record.commits, others);
    for (const status of record.statuses) checkStatus(oracle, status);
    for (const read of record.reads) checkRead(oracle, read);
    const answered = record.commits.filter((outcome) => outcome.answer).length;
    assert.ok(answered > 0, 'some requests were answered');
  });
}
