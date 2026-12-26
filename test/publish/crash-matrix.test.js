// R3 P8a crash matrix: the publication's commit point (commitLoop's CAS and resolveUnknown's resend)
// now goes through the package's restorable single-shot ref write (D7). Each scenario crashes or
// loses a store answer at one point of the commit and recovers; the test records every ref CAS sent
// (key, body byte for byte, precondition token, create-only or If-Match) and the result and intent
// states of every step, and asserts:
//   - expectations per scenario on the new build (always);
//   - with FOLIWAKE_BASE_ENGINE (a built checkout of main before P8a), the identical record from
//     the old build: same CASes in the same order with the same bytes and tokens, same retries,
//     same results. IDs, hashes, tokens and paths differ per run and are normalised by order of
//     first appearance. Without the base build that comparison is reported as SKIPPED.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import * as current from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, dbIn, fakeClock, makeWorkspace, questionsPage, writeContent } from './helpers.js';

after(cleanupAll);

const BASE = process.env.FOLIWAKE_BASE_ENGINE ? path.resolve(process.env.FOLIWAKE_BASE_ENGINE) : null;
const baseSkip = !BASE
  ? 'FOLIWAKE_BASE_ENGINE is not set (a built checkout of main before P8a); SKIPPED, not passed'
  : !existsSync(path.join(BASE, 'dist', 'publish', 'index.js'))
    ? `FOLIWAKE_BASE_ENGINE=${BASE} has no built dist/; SKIPPED, not passed`
    : false;

class Crash extends Error {}

const REF = /^refs\/(live|preview)\.json$/;

/**
 * A memory store that records every ref CAS: create-only or If-Match, body and token. It comes from
 * the same build as the publisher, so its StoreError is that build's class.
 */
function recorded(createStore) {
  const memory = createStore();
  const cas = [];
  // Called before a ref CAS reaches the store: (number of ref CASes so far, key) — a test can make
  // another writer move the ref there.
  const control = { beforeRefWrite: null };
  const store = {
    kind: memory.kind,
    get: (key) => {
      if (REF.test(key)) cas.push({ op: 'read', key });
      return memory.get(key);
    },
    putCreateOnly: async (key, bytes, ct) => {
      if (REF.test(key)) {
        await control.beforeRefWrite?.(cas.filter((c) => c.op !== 'read').length, key);
        cas.push({ op: 'create-only', key, body: Buffer.from(bytes).toString('utf8'), token: null, ct });
      }
      return memory.putCreateOnly(key, bytes, ct);
    },
    putIfMatch: async (key, bytes, token, ct) => {
      if (REF.test(key)) {
        await control.beforeRefWrite?.(cas.filter((c) => c.op !== 'read').length, key);
        cas.push({ op: 'if-match', key, body: Buffer.from(bytes).toString('utf8'), token, ct });
      }
      return memory.putIfMatch(key, bytes, token, ct);
    },
  };
  return { memory, store, cas, control };
}

/** Replaces run-specific values (IDs, hashes, tokens, the workspace path) by their order of first appearance. */
function normaliser(ws) {
  const seen = new Map();
  const name = (value, kind) => {
    if (!seen.has(value)) seen.set(value, `<${kind}${seen.size}>`);
    return seen.get(value);
  };
  return (value) =>
    JSON.parse(
      JSON.stringify(value)
        .replaceAll(ws, '<WS>')
        .replace(/mem-\d+-[0-9a-f]{8}/g, (m) => name(m, 'token'))
        .replace(/[0-9a-f]{32,64}/g, (m) => name(m, 'id')),
    );
}

const brief = (r) => ({ state: r.state, code: r.code ?? null, generation: r.generation ?? null, superseded: r.superseded ?? null, message: r.message ?? null });

/**
 * One scenario on the publisher module `mod`: init (and a first publish), then `steps(ctx)`.
 * ctx: publish/preview/recover on the open publisher, reopen() (a new process), arm(hook) (a crash
 * in that hook on its next call), fault(...) on the memory store, states(opId).
 */
const failingPurger = () => ({ kind: 'failing', target: 'failing-cache', purge: async () => {
  throw new Error('purge service down');
} });

async function run({ publish: mod, createStore }, steps, { purger = 'recording' } = {}) {
  const ws = await makeWorkspace();
  const { memory, store, cas, control } = recorded(createStore);
  const clock = fakeClock();
  const armed = new Set();
  const hooks = Object.fromEntries(['afterPrepared', 'beforeCas', 'afterCas'].map((h) => [h, async () => {
    if (armed.delete(h)) throw new Crash(`simulated crash in ${h}`);
  }]));
  const purgerOption = purger === 'none' ? { purger: null } : purger === 'failing' ? { purger: failingPurger() } : {};
  let dbPath = dbIn(ws);
  const openPublisher = () => mod.createPublisher({ store, dbPath, cwd: ws, settleDelayMs: 20, now: clock.now, hooks, ...purgerOption });
  let publisher = await openPublisher();
  const out = [];
  const step = async (label, fn) => {
    const from = cas.length;
    let result;
    try {
      const value = await fn();
      result = value && typeof value === 'object' && 'state' in value ? brief(value) : value?.operations ? { operations: value.operations.map(brief) } : value ?? null;
    } catch (error) {
      result = { throws: error instanceof Crash ? 'Crash' : `${error.name}: ${error.message}` };
    }
    clock.advance(1000);
    out.push({ label, result, cas: cas.slice(from) });
  };
  const ctx = {
    ws,
    memory,
    control,
    step,
    arm: (hook) => armed.add(hook),
    fault: (f) => memory.injectFault(f),
    clear: () => memory.clearFaults(),
    init: () => publisher.init({ requestedBy: 'test' }),
    publish: (pages) => publisher.publish({ pages, requestedBy: 'test' }),
    preview: (pages) => publisher.preview({ pages, requestedBy: 'test' }),
    recover: () => publisher.recover(),
    reopen: async () => {
      publisher.close();
      publisher = await openPublisher();
    },
    // A new process whose state database is gone (a fresh file): the pending intent is missing.
    reopenWithoutIntent: async () => {
      publisher.close();
      dbPath = dbIn(ws, 'fresh.sqlite');
      publisher = await openPublisher();
    },
    // Due invalidations run (the clock passes the settle delay); what is left, and the purge audit.
    drain: async () => {
      clock.advance(60_000);
      await publisher.runInvalidations({ wait: true, timeoutMs: 2000 });
      const status = await publisher.status();
      return {
        drained: status.operations.map((o) => [o.kind, o.state]),
        pendingInvalidations: status.pendingInvalidations,
        purges: publisher.purgeLog().map((p) => [p.phase, p.allHtml]),
      };
    },
    states: (opId) => publisher.history(opId).map((h) => h.state),
    edit: (text) => writeContent(ws, 'questions.md', questionsPage(text)),
  };
  try {
    await steps(ctx);
  } finally {
    publisher.close();
  }
  return normaliser(ws)(out);
}

// ------------------------------------------------------------------ the matrix

const MATRIX = {
  'healthy: init, publish, first preview (create-only), preview update (If-Match)': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Healthy.');
    await c.step('publish', () => c.publish(['questions']));
    await c.edit('Healthy preview.');
    await c.step('first preview', () => c.preview(['questions']));
    await c.edit('Healthy preview 2.');
    await c.step('preview update', () => c.preview(['questions']));
  },
  'init: crash before the CAS (commit_pending) → recover resends the create-only CAS': async (c) => {
    c.arm('beforeCas');
    await c.step('init crashes', () => c.init());
    await c.reopen();
    await c.step('recover', () => c.recover());
  },
  'publish: crash after prepared (before commit_pending) → recover marks it failed, no CAS': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Crash after prepared.');
    c.arm('afterPrepared');
    await c.step('publish crashes', () => c.publish(['questions']));
    await c.reopen();
    await c.step('recover', () => c.recover());
  },
  'publish: crash at commit_pending before the CAS → recover resends the identical If-Match CAS': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Crash before CAS.');
    c.arm('beforeCas');
    await c.step('publish crashes', () => c.publish(['questions']));
    await c.reopen();
    await c.step('recover', () => c.recover());
    await c.step('recover again (idempotent)', () => c.recover());
  },
  'publish: CAS applied, crash before the commit was recorded → recover proves it, no resend': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Crash after CAS.');
    c.arm('afterCas');
    await c.step('publish crashes', () => c.publish(['questions']));
    await c.reopen();
    await c.step('recover', () => c.recover());
  },
  'publish: initial CAS response lost after it applied (ambiguous) → resolved without a resend': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Lost response applied.');
    c.fault({ op: 'putIfMatch', key: 'refs/live.json', when: 'after', kind: 'ambiguous', times: 1 });
    await c.step('publish', () => c.publish(['questions']));
  },
  'publish: initial CAS not applied (ambiguous) → identical resend': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Ambiguous not applied.');
    c.fault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous', times: 1 });
    await c.step('publish', () => c.publish(['questions']));
  },
  'publish: initial CAS unavailable → identical resend': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Unavailable.');
    c.fault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'unavailable', times: 1 });
    await c.step('publish', () => c.publish(['questions']));
  },
  'publish: lost response on the RECOVERY resend → the loop continues and proves the commit (no lostCas)': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Lost resend.');
    c.fault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous', times: 1 });
    c.fault({ op: 'putIfMatch', key: 'refs/live.json', when: 'after', kind: 'ambiguous', times: 1 });
    await c.step('publish', () => c.publish(['questions']));
  },
  'publish: every resend unknown → commit_unknown after MAX_RESOLVE_ATTEMPTS; recover later commits': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Persistently unknown.');
    c.fault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'unavailable', times: 50 });
    await c.step('publish', () => c.publish(['questions']));
    c.clear();
    await c.reopen();
    await c.step('recover', () => c.recover());
  },
  'publish: ref read fails while resolving → commit_unknown; recover later proves the commit': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Unresolvable now.');
    // Armed when the CAS is sent (not before publish(), whose own base read would consume it): the
    // CAS applies but its answer is lost, and the first resolution read of the ref fails.
    c.control.beforeRefWrite = async (n, key) => {
      if (n !== 1 || key !== 'refs/live.json') return;
      c.control.beforeRefWrite = null;
      c.fault({ op: 'putIfMatch', key: 'refs/live.json', when: 'after', kind: 'ambiguous', times: 1 });
      c.fault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable', times: 1 });
    };
    await c.step('publish', () => c.publish(['questions']));
    await c.reopen();
    await c.step('recover', () => c.recover());
  },
  'publish: crash before the CAS, then a later commit supersedes it → recover does not resend': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Stale one.');
    c.arm('beforeCas');
    await c.step('publish A crashes', () => c.publish(['questions']));
    await c.reopen();
    await c.edit('Newer one.');
    // A second publication on a new publisher (its own operation) while A is pending.
    await c.step('publish B', () => c.publish(['questions']));
    await c.step('recover', () => c.recover());
  },
  'publish: the recovery resend conflicts (another writer moved the ref meanwhile) → re-read and classify again': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Resend conflict.');
    c.fault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous', times: 1 });
    // Before the resend (the third ref write: init, the lost CAS, the resend), another writer
    // rewrites the ref with the same bytes: its token changes, so the resend's If-Match fails.
    c.control.beforeRefWrite = async (n, key) => {
      if (n !== 2 || key !== 'refs/live.json') return;
      c.control.beforeRefWrite = null;
      const now = await c.memory.get(key);
      await c.memory.putIfMatch(key, now.body, now.token, 'application/json');
    };
    await c.step('publish', () => c.publish(['questions']));
  },
  'publish: CAS applied, crash, then the state database is lost (missing intent) → recovery purges everything once': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Missing intent.');
    c.arm('afterCas');
    await c.step('publish crashes', () => c.publish(['questions']));
    await c.reopenWithoutIntent();
    await c.step('recover', () => c.recover());
    await c.step('drain', () => c.drain());
    await c.step('recover again (idempotent)', () => c.recover());
  },
  'publish: crash after the CAS, recover, then drain the cache refresh (recording purger)': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Drain recording.');
    c.arm('afterCas');
    await c.step('publish crashes', () => c.publish(['questions']));
    await c.reopen();
    await c.step('recover', () => c.recover());
    await c.step('drain', () => c.drain());
  },
  'publish: a non-retryable store error on the CAS → commit_unknown (guarded); recover resends and commits': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Integrity.');
    c.fault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'integrity', times: 1 });
    await c.step('publish', () => c.publish(['questions']));
    await c.reopen();
    await c.step('recover', () => c.recover());
  },
  'first preview: create-only CAS not applied (ambiguous) → identical create-only resend': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('First preview ambiguous.');
    c.fault({ op: 'putCreateOnly', key: 'refs/preview.json', when: 'before', kind: 'ambiguous', times: 1 });
    await c.step('first preview', () => c.preview(['questions']));
  },
  'first preview: crash before the CAS → recover resends create-only': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('First preview crash.');
    c.arm('beforeCas');
    await c.step('first preview crashes', () => c.preview(['questions']));
    await c.reopen();
    await c.step('recover', () => c.recover());
  },
  'preview update: lost response after it applied → resolved, no resend': async (c) => {
    await c.step('init', () => c.init());
    await c.edit('Preview 1.');
    await c.step('first preview', () => c.preview(['questions']));
    await c.edit('Preview 2.');
    c.fault({ op: 'putIfMatch', key: 'refs/preview.json', when: 'after', kind: 'ambiguous', times: 1 });
    await c.step('preview update', () => c.preview(['questions']));
  },
};

// Scenarios run with a purger other than the default recording one.
const PURGER = {
  'publish with a failing purge service: crash after the CAS, recover, drain (the refresh stays pending)': 'failing',
  'publish without a cache: crash after the CAS, recover, drain (nothing to refresh)': 'none',
};
const DRAIN_SCENARIO = async (c) => {
  await c.step('init', () => c.init());
  await c.edit('Drain.');
  c.arm('afterCas');
  await c.step('publish crashes', () => c.publish(['questions']));
  await c.reopen();
  await c.step('recover', () => c.recover());
  await c.step('drain', () => c.drain());
};
for (const name of Object.keys(PURGER)) MATRIX[name] = DRAIN_SCENARIO;
const runMatrix = (build, name) => run(build, MATRIX[name], { purger: PURGER[name] ?? 'recording' });
const NEW = { publish: current, createStore: createMemoryStore };

// Expectations per scenario on the new build (they run with or without the base build).
const writesOf = (cas) => cas.filter((c) => c.op !== 'read');
const at = (rows, label) => {
  const row = rows.find((r) => r.label === label);
  assert.ok(row, `no step ${label}`);
  return row;
};
const sent = (rows, label) => writesOf(at(rows, label).cas).map((c) => `${c.op} ${c.key}`);
const states = (rows, label) => at(rows, label).result.operations.map((o) => o.state);
const ok = (rows, label, state, generation) => assert.deepEqual([at(rows, label).result.state, at(rows, label).result.generation], [state, generation], label);
const sameBytes = (rows, label) => {
  const cas = writesOf(at(rows, label).cas);
  assert.ok(cas.every((c) => c.body === cas[0].body && c.token === cas[0].token), `${label}: every CAS sends the same bytes and token`);
  return cas;
};
const LIVE_IF = 'if-match refs/live.json';
const EXPECT = {
  'healthy: init, publish, first preview (create-only), preview update (If-Match)': (r) => {
    assert.deepEqual([...sent(r, 'init'), ...sent(r, 'publish'), ...sent(r, 'first preview'), ...sent(r, 'preview update')], ['create-only refs/live.json', LIVE_IF, 'create-only refs/preview.json', 'if-match refs/preview.json']);
    ok(r, 'publish', 'committed', 2);
    ok(r, 'preview update', 'done', 2);
    assert.ok(r.flatMap((x) => writesOf(x.cas)).every((c) => c.ct === 'application/json'));
  },
  'init: crash before the CAS (commit_pending) → recover resends the create-only CAS': (r) => {
    assert.deepEqual(sent(r, 'init crashes'), []);
    assert.deepEqual(sent(r, 'recover'), ['create-only refs/live.json']);
    assert.deepEqual(states(r, 'recover'), ['committed']);
  },
  'publish: crash after prepared (before commit_pending) → recover marks it failed, no CAS': (r) => {
    assert.deepEqual([...sent(r, 'publish crashes'), ...sent(r, 'recover')], []);
    assert.deepEqual(at(r, 'recover').result.operations.map((o) => [o.state, o.code]), [['failed', 'PUBLISH_INTERRUPTED']]);
  },
  'publish: crash at commit_pending before the CAS → recover resends the identical If-Match CAS': (r) => {
    assert.deepEqual(sent(r, 'publish crashes'), []);
    assert.deepEqual(sent(r, 'recover'), [LIVE_IF]);
    assert.deepEqual(states(r, 'recover'), ['committed']);
    assert.deepEqual(at(r, 'recover again (idempotent)').result, { operations: [] });
    assert.deepEqual(sent(r, 'recover again (idempotent)'), []);
  },
  'publish: CAS applied, crash before the commit was recorded → recover proves it, no resend': (r) => {
    assert.deepEqual(sent(r, 'publish crashes'), [LIVE_IF]);
    assert.deepEqual(sent(r, 'recover'), [], 'no resend');
    assert.deepEqual(states(r, 'recover'), ['committed']);
  },
  'publish: initial CAS response lost after it applied (ambiguous) → resolved without a resend': (r) => {
    assert.deepEqual(sent(r, 'publish'), [LIVE_IF]);
    ok(r, 'publish', 'committed', 2);
  },
  'publish: initial CAS not applied (ambiguous) → identical resend': (r) => {
    assert.deepEqual(sent(r, 'publish'), [LIVE_IF, LIVE_IF]);
    sameBytes(r, 'publish');
    ok(r, 'publish', 'committed', 2);
    const note = 'CAS outcome unknown: The storage of this site did not answer clearly.';
    assert.equal(at(r, 'publish').result.message, note, 'the commit_unknown note');
  },
  'publish: initial CAS unavailable → identical resend': (r) => {
    assert.deepEqual(sent(r, 'publish'), [LIVE_IF, LIVE_IF]);
    sameBytes(r, 'publish');
    ok(r, 'publish', 'committed', 2);
  },
  'publish: lost response on the RECOVERY resend → the loop continues and proves the commit (no lostCas)': (r) => {
    assert.deepEqual(sent(r, 'publish'), [LIVE_IF, LIVE_IF], 'no third CAS');
    sameBytes(r, 'publish');
    ok(r, 'publish', 'committed', 2);
  },
  'publish: every resend unknown → commit_unknown after MAX_RESOLVE_ATTEMPTS; recover later commits': (r) => {
    // The initial CAS plus one resend per resolution attempt (MAX_RESOLVE_ATTEMPTS = 4).
    assert.deepEqual(sent(r, 'publish'), [LIVE_IF, LIVE_IF, LIVE_IF, LIVE_IF, LIVE_IF]);
    const first = sameBytes(r, 'publish')[0];
    assert.equal(at(r, 'publish').result.code, 'PUBLISH_COMMIT_UNKNOWN');
    assert.deepEqual(writesOf(at(r, 'recover').cas), [first], 'recover resends the same bytes once');
    assert.deepEqual(states(r, 'recover'), ['committed']);
  },
  'publish: ref read fails while resolving → commit_unknown; recover later proves the commit': (r) => {
    assert.deepEqual(sent(r, 'publish'), [LIVE_IF]);
    assert.equal(at(r, 'publish').result.code, 'PUBLISH_COMMIT_UNKNOWN');
    assert.match(at(r, 'publish').result.message, /Cannot resolve CAS outcome yet/);
    assert.deepEqual(sent(r, 'recover'), [], 'the applied CAS is proven, not resent');
    assert.deepEqual(states(r, 'recover'), ['committed']);
  },
  'publish: crash before the CAS, then a later commit supersedes it → recover does not resend': (r) => {
    assert.deepEqual(sent(r, 'publish A crashes'), []);
    ok(r, 'publish B', 'committed', 2);
    assert.deepEqual(sent(r, 'recover'), [], 'the stale CAS is never sent');
    assert.deepEqual(at(r, 'recover').result.operations.map((o) => [o.state, o.code]), [['conflict', 'PUBLISH_CONFLICT']]);
  },
  'publish: the recovery resend conflicts (another writer moved the ref meanwhile) → re-read and classify again': (r) => {
    const cas = writesOf(at(r, 'publish').cas);
    assert.deepEqual(cas.map((c) => `${c.op} ${c.key}`), [LIVE_IF, LIVE_IF, LIVE_IF]);
    assert.deepEqual([cas[1].body, cas[1].token], [cas[0].body, cas[0].token], 'the resend is identical');
    assert.notEqual(cas[2].token, cas[0].token, 'after the conflict: a rebased CAS on the moved ref');
    ok(r, 'publish', 'committed', 2);
    // base read, resolution read, re-read after the resend's conflict (classify again), rebase read.
    assert.equal(at(r, 'publish').cas.filter((c) => c.op === 'read').length, 4);
  },
  'publish: CAS applied, crash, then the state database is lost (missing intent) → recovery purges everything once': (r) => {
    assert.deepEqual(sent(r, 'recover'), []);
    assert.deepEqual(states(r, 'recover'), ['invalidation_pending']);
    assert.match(at(r, 'recover').result.operations[0].message, /have no invalidation state in this database; purging all HTML/);
    assert.deepEqual(at(r, 'drain').result.purges, [['immediate', true], ['final', true]]);
    assert.equal(at(r, 'drain').result.pendingInvalidations, 0);
    assert.deepEqual(at(r, 'recover again (idempotent)').result, { operations: [] });
  },
  'publish: crash after the CAS, recover, then drain the cache refresh (recording purger)': (r) => {
    assert.deepEqual(sent(r, 'recover'), []);
    assert.deepEqual(states(r, 'recover'), ['committed']);
    assert.equal(at(r, 'drain').result.pendingInvalidations, 0);
    // init's full purge, then the recovered publication's own (immediate and final).
    assert.deepEqual(at(r, 'drain').result.purges, [['immediate', true], ['immediate', false], ['final', true], ['final', false]]);
    assert.deepEqual(at(r, 'drain').result.drained, [['code_release', 'done'], ['content_publish', 'done']]);
  },
  'publish: a non-retryable store error on the CAS → commit_unknown (guarded); recover resends and commits': (r) => {
    assert.deepEqual(sent(r, 'publish'), [LIVE_IF]);
    assert.equal(at(r, 'publish').result.code, 'PUBLISH_COMMIT_UNKNOWN');
    assert.match(at(r, 'publish').result.message, /holds a missing or unexpected record/);
    assert.deepEqual(sent(r, 'recover'), [LIVE_IF]);
    assert.deepEqual(writesOf(at(r, 'recover').cas)[0].body, writesOf(at(r, 'publish').cas)[0].body);
    assert.deepEqual(states(r, 'recover'), ['committed']);
  },
  'first preview: create-only CAS not applied (ambiguous) → identical create-only resend': (r) => {
    assert.deepEqual(sent(r, 'first preview'), ['create-only refs/preview.json', 'create-only refs/preview.json']);
    sameBytes(r, 'first preview');
    ok(r, 'first preview', 'done', 1);
  },
  'first preview: crash before the CAS → recover resends create-only': (r) => {
    assert.deepEqual(sent(r, 'first preview crashes'), []);
    assert.deepEqual(sent(r, 'recover'), ['create-only refs/preview.json']);
    assert.deepEqual(states(r, 'recover'), ['done']);
  },
  'preview update: lost response after it applied → resolved, no resend': (r) => {
    assert.deepEqual(sent(r, 'preview update'), ['if-match refs/preview.json']);
    ok(r, 'preview update', 'done', 2);
  },
  'publish with a failing purge service: crash after the CAS, recover, drain (the refresh stays pending)': (r) => {
    assert.deepEqual(sent(r, 'recover'), []);
    assert.deepEqual(states(r, 'recover'), ['committed']);
    assert.ok(at(r, 'drain').result.pendingInvalidations > 0, 'a failed purge keeps its refresh obligation');
    assert.deepEqual(at(r, 'drain').result.purges, [], 'a failed purge is not an audit entry');
  },
  'publish without a cache: crash after the CAS, recover, drain (nothing to refresh)': (r) => {
    assert.deepEqual(sent(r, 'recover'), []);
    assert.deepEqual(states(r, 'recover'), ['done']);
    assert.equal(at(r, 'drain').result.pendingInvalidations, 0);
    assert.deepEqual(at(r, 'drain').result.purges, []);
  },
};

describe('P8a crash matrix on the new build: expectations per scenario', () => {
  test('every scenario has expectations', () => {
    assert.deepEqual(Object.keys(MATRIX).filter((name) => !EXPECT[name]), []);
  });
  for (const name of Object.keys(MATRIX)) {
    test(name, async () => EXPECT[name](await runMatrix(NEW, name)));
  }
});

describe('P8a crash matrix: old (main before P8a) and new send identical CASes and give identical results', { skip: baseSkip }, () => {
  for (const name of Object.keys(MATRIX)) {
    test(name, async () => {
      const base = {
        publish: await import(pathToFileURL(path.join(BASE, 'dist', 'publish', 'index.js')).href),
        createStore: (await import(pathToFileURL(path.join(BASE, 'dist', 'store', 'memory.js')).href)).createMemoryStore,
      };
      const before = await runMatrix(base, name);
      const afterRun = await runMatrix(NEW, name);
      assert.deepEqual(afterRun, before);
    });
  }
});
