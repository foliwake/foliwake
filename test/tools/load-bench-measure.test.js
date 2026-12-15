// The load-test bench, review round 3 (tools/bench): measurement marks the installation dirty before its first
// destructive step and clean only after a verified final restore; failures stay visible in results and the
// report; the head publish is the last live advance; every stored writer is found by the walker's own query;
// every authenticated request asks the endpoint guard (the guard and phase growth: load-bench-publish.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import { analyse } from '../../tools/bench/lib/analysis.mjs';
import { cleanAt } from '../../tools/bench/lib/build.mjs';
import { generatePlan } from '../../tools/bench/lib/generate.mjs';
import { measureSteps, measureStates } from '../../tools/bench/lib/measure.mjs';
import { endpointGuard } from '../../tools/bench/lib/ownership.mjs';
import { renderReport } from '../../tools/bench/lib/report.mjs';
import { storedWriters } from '../../tools/bench/lib/stored-writers.mjs';

const BENCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools/bench');
const profileOf = (name) => JSON.parse(readFileSync(path.join(BENCH, 'profiles', `${name}.json`), 'utf8'));
const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

test('measurement is dirty from its first destructive step until the verified final restore', async () => {
  const final = { index: 105 };
  const { dirty, clean } = measureStates(final);
  assert.ok(!cleanAt(dirty, final), 'an interrupted measurement is recovered like an unclean build stop');
  assert.ok(cleanAt(clean, final));
  const calls = [];
  const step = (name) => async () => calls.push(name);
  const steps = {
    recover: step('recover'),
    complete: step('complete'),
    open: step('open'),
    markDirty: step('dirty'),
    destructive: step('A+E'),
    restoreFinal: step('restore'),
    markClean: step('clean'),
    readOnly: step('C+D'),
  };
  await measureSteps(steps);
  assert.deepEqual(calls, ['recover', 'complete', 'open', 'dirty', 'A+E', 'restore', 'clean', 'C+D']);
  calls.length = 0;
  const killed = {
    ...steps,
    destructive: async () => {
      calls.push('A+E');
      throw new Error('killed');
    },
  };
  await assert.rejects(measureSteps(killed), /killed/);
  assert.deepEqual(calls, ['recover', 'complete', 'open', 'dirty', 'A+E'], 'never marked clean');
  calls.length = 0;
  const failedRestore = {
    ...steps,
    restoreFinal: async () => {
      throw new Error('extraction');
    },
  };
  await assert.rejects(measureSteps(failedRestore), /extraction/);
  assert.ok(!calls.includes('clean'));
});

function measured(extra = {}) {
  const right = { correct: true, ttfbMs: 1, key: 'k' };
  return {
    depthsMeasured: [10],
    failures: {},
    A: [],
    C: [right],
    D: {
      warmUp: [right],
      warm: { k: [right] },
      concurrency: [{ clients: 1, total: 1, throughput: 1, samples: [right] }],
      openLoop: { rate: 1, total: 1, samples: [right] },
      bursts: { oneKey: { requests: 1, samples: [right] }, distinctKeys: { requests: 1, samples: [right] } },
    },
    E: [],
    ...extra,
  };
}

const inputs = (measure) => ({
  manifest: { id: 'r', profile: { name: 'small' }, image: { id: 'x' }, limits: [], host: { cpu: {} }, store: {} },
  plan: { depth: 10 },
  series: [],
  phases: [],
  checkpoints: [],
  measured: measure,
});

test('a failed warm-up stays visible in results and in the report', () => {
  const failing = measured({ failures: { 'D.warmUp': 1 } });
  failing.D.warmUp = [{ correct: false, key: 'k', error: 'refused' }];
  const results = analyse(inputs(failing));
  assert.equal(results.scenarios.status, 'failed');
  assert.deepEqual(results.scenarios.failures, { 'D.warmUp': 1 });
  assert.equal(results.scenarios.D.warmUp.wrong, 1);
  const report = renderReport(results, inputs(failing).manifest);
  assert.match(report, /Scenarios: FAILED/);
  assert.match(report, /D\.warmUp/);
  assert.equal(analyse(inputs(measured())).scenarios.status, 'passed');
  const legacy = measured();
  delete legacy.failures;
  assert.equal(analyse(inputs(legacy)).scenarios.status, 'unverified');
});

test('the head publish is the last live advance of every plan', () => {
  for (const name of ['small', 'medium', 'issue-102']) {
    for (const seed of ['51', '17', 'a', 'b', 'c', 'd']) {
      const plan = generatePlan(profileOf(name), seed);
      const head = plan.ops.findIndex((op) => op.event === 'head');
      const later = plan.ops.slice(head + 1).filter((op) => op.expect.live);
      assert.deepEqual(
        later.map((op) => op.kind),
        [],
        `${name}/${seed}`,
      );
    }
  }
});

test('the walker finds an old pending operation behind more than 100 newer finished ones', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bench-writers-'));
  dirs.push(dir);
  const db = new DatabaseSync(path.join(dir, 'publisher.sqlite'));
  db.exec('CREATE TABLE core_operations (id TEXT, state TEXT, delivery TEXT, started_at TEXT)');
  db.exec('CREATE TABLE operations (operation_id TEXT, state TEXT)');
  db.exec('CREATE TABLE invalidations (id INTEGER, state TEXT)');
  const insert = db.prepare('INSERT INTO core_operations VALUES (?, ?, ?, ?)');
  insert.run('co_old', 'queued', null, '2026-01-01');
  insert.run('co_delivering', 'succeeded', JSON.stringify({ state: 'pending' }), '2026-01-02');
  for (let i = 0; i < 150; i++) insert.run(`co_${i}`, 'succeeded', JSON.stringify({ state: 'done' }), `2026-02-${i}`);
  db.prepare('INSERT INTO operations VALUES (?, ?)').run('op_1', 'commit_unknown');
  db.prepare('INSERT INTO operations VALUES (?, ?)').run('op_2', 'done');
  db.prepare('INSERT INTO invalidations VALUES (?, ?)').run(1, 'pending');
  db.close();
  assert.deepEqual(storedWriters(dir), {
    coreUnfinished: 1,
    coreDeliveryPending: 1,
    publisherUnfinished: 1,
    invalidationsPending: 1,
  });
});

test('authenticated traffic stops when the verified container is replaced', async () => {
  let now = 0;
  let identity = { id: 'c1', startedAt: 't1' };
  const guard = endpointGuard({ inspectIdentity: async () => identity, clock: () => (now += 2000) });
  guard.pin({ id: 'c1', startedAt: 't1' });
  await guard.check();
  identity = { id: 'c2', startedAt: 't2' };
  await assert.rejects(guard.check(), /replaced/);
  identity = null;
  await assert.rejects(guard.check(), /replaced|not running/);
});

test('every authenticated request asks the guard first', async () => {
  const { rpcClient } = await import('../../tools/bench/lib/rpc.mjs');
  const guard = { check: async () => Promise.reject(new Error('the endpoint was replaced')) };
  const core = rpcClient({ origin: 'http://localhost:9', port: 9, token: 't', guard });
  await assert.rejects(core.call('sites.status', { site: 'bench' }), /replaced/);
});
