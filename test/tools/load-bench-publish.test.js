// The load-test bench's published results (tools/bench), without Docker: every completed measurement, failed
// ones included, replaces the summaries; results and report name their measurement, and export refuses a set
// that mixes two; a build killed before its manifest was completed is completed from the final checkpoint;
// the endpoint guard with its production interval; phase growth with the steps the build really watches.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { achievedFrom, completeManifest } from '../../tools/bench/lib/achieved.mjs';
import { phaseFlags } from '../../tools/bench/lib/build.mjs';
import { OUT, openContext } from '../../tools/bench/lib/context.mjs';
import { exportRun } from '../../tools/bench/lib/export.mjs';
import { completeFromFinal, measureSteps, recordMeasurement } from '../../tools/bench/lib/measure.mjs';
import { ENDPOINT_TTL_MS, endpointGuard } from '../../tools/bench/lib/ownership.mjs';
import { writeReport } from '../../tools/bench/lib/report.mjs';

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const MANIFEST = {
  profile: { name: 'small' },
  image: { id: 'sha256:aa' },
  seed: 's',
  host: { cpu: {} },
  store: { variant: 'sqlite' },
  origin: 'http://localhost:18610',
  ports: { server: 18610, jaeger: 18611 },
  tracing: { serverEnv: {} },
  achieved: null,
  snapshot: null,
  scenarios: {},
  limits: [],
};

/** A built run's folder, without an installation: { id, dir, ctx }. */
async function fakeRun() {
  const id = `test-publish-${randomBytes(4).toString('hex')}`;
  const dir = path.join(OUT, id);
  dirs.push(dir);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'run.json'), JSON.stringify({ ...MANIFEST, id }));
  await writeFile(path.join(dir, 'plan.json'), JSON.stringify({ depth: 10, finalLive: {} }));
  return { id, dir, ctx: await openContext(id, { online: false }) };
}

/** A measurement whose warm-up is right or wrong; `started` tells two of them apart. */
function measurement(started, correct) {
  const cell = { samples: [{ key: 'k', ttfbMs: 1, correct: true }] };
  const D = {
    warmUp: [{ key: 'k', correct }],
    warm: { k: cell.samples },
    concurrency: [cell],
    openLoop: cell,
    bursts: { oneKey: cell, distinctKeys: cell },
  };
  return { started, keys: [], depthsMeasured: [10], A: [], C: cell.samples, D, E: [] };
}

async function exported(id) {
  const to = await mkdtemp(path.join(os.tmpdir(), 'bench-export-'));
  dirs.push(to);
  await exportRun(id, to);
  const read = (name) => readFile(path.join(to, id, name), 'utf8');
  return { results: JSON.parse(await read('results.json')), report: await read('report.md') };
}

test('a failed remeasurement replaces the earlier passing summaries before it fails the command', async () => {
  const { id, ctx } = await fakeRun();
  await recordMeasurement(ctx, measurement('first', true));
  await writeReport(id);
  const passing = await exported(id);
  assert.equal(passing.results.scenarios.status, 'passed');
  await assert.rejects(recordMeasurement(ctx, measurement('second', false)), /wrong answers.*D\.warmUp/);
  const failing = await exported(id);
  assert.equal(failing.results.scenarios.status, 'failed');
  assert.match(failing.report, /Scenarios: FAILED/);
  assert.notEqual(failing.results.measurement, passing.results.measurement);
});

test('a kill between the writes leaves a set that export refuses until the report is generated again', async () => {
  const { id, dir, ctx } = await fakeRun();
  const names = ['measure.json', 'run.json', 'results.json', 'report.md'];
  const readSet = () => Promise.all(names.map((name) => readFile(path.join(dir, name), 'utf8')));
  await recordMeasurement(ctx, measurement('first', true));
  const before = await readSet();
  await recordMeasurement(ctx, measurement('second', false)).catch(() => {});
  const now = await readSet();
  for (let written = 1; written < names.length; written++) {
    const mixed = names.map((_, index) => (index < written ? now[index] : before[index]));
    await Promise.all(names.map((name, index) => writeFile(path.join(dir, name), mixed[index])));
    const to = await mkdtemp(path.join(os.tmpdir(), 'bench-export-'));
    dirs.push(to);
    await assert.rejects(exportRun(id, to), /another measurement/, `${written} of ${names.length} written`);
    assert.deepEqual(await readdir(to), [], 'nothing is copied');
    await writeReport(id);
    assert.equal((await exported(id)).results.scenarios.status, 'failed');
  }
});

test('a measurement without its summaries is not exported; a build without a measurement is', async () => {
  const { id, dir, ctx } = await fakeRun();
  await writeReport(id);
  assert.equal((await exported(id)).results.measurement, null);
  await recordMeasurement(ctx, measurement('first', true));
  await rm(path.join(dir, 'report.md'));
  await assert.rejects(exported(id), /another measurement/);
});

test('one summary of another measurement is enough to refuse the export, whichever it is', async () => {
  const { id, dir, ctx } = await fakeRun();
  const summaries = ['run.json', 'results.json', 'report.md'];
  const read = (name) => readFile(path.join(dir, name), 'utf8');
  await recordMeasurement(ctx, measurement('first', true));
  const earlier = await Promise.all(summaries.map(read));
  await recordMeasurement(ctx, measurement('second', true));
  for (const [index, name] of summaries.entries()) {
    const current = await read(name);
    await writeFile(path.join(dir, name), earlier[index]);
    const onlyThis = new RegExp(`refusing export: ${name.replace('.', '[.]')} missing`);
    await assert.rejects(exported(id), onlyThis);
    await writeFile(path.join(dir, name), current);
  }
  await exported(id);
});

const FINAL = {
  index: 2,
  files: { data: { bytes: 7, sha256: 'd' }, project: { bytes: 3, sha256: 'p' } },
  walk: {
    live: { depth: 3, kinds: { content_publish: 2, code_release: 1 }, head: { pages: 9 }, mediaEver: 4 },
    store: { objects: 5, bytes: 6 },
    databases: [],
  },
};

test('a build killed after its final checkpoint gets its achieved workload and snapshot from it', async () => {
  const { dir, ctx } = await fakeRun();
  const op = (index, kind) => ({ type: 'op', index, kind, movedLive: true, depthBefore: index, depthAfter: index + 1 });
  const lines = [op(0, 'initial'), op(1, 'publish'), { type: 'flag' }].map((record) => JSON.stringify(record));
  await writeFile(path.join(dir, 'series.jsonl'), `${lines.join('\n')}\n`);
  await completeManifest(ctx, FINAL);
  const manifest = JSON.parse(await readFile(path.join(dir, 'run.json'), 'utf8'));
  assert.equal(manifest.achieved.depth, 3);
  assert.equal(manifest.achieved.pagesInHead, 9);
  assert.deepEqual(manifest.achieved.operationsByKind, { initial: 1, publish: 1 });
  assert.deepEqual(manifest.snapshot, { checkpoint: 2, ...FINAL.files });
});

test('measure finds the final checkpoint and completes the manifest from the run folder alone', async () => {
  const { id, dir } = await fakeRun();
  await writeFile(path.join(dir, 'plan.json'), JSON.stringify({ depth: 3, ops: [{}, {}], finalLive: {} }));
  const ops = [0, 1].map((index) => JSON.stringify({ type: 'op', index, kind: 'publish' }));
  await writeFile(path.join(dir, 'series.jsonl'), `${ops.join('\n')}\n`);
  await assert.rejects(completeFromFinal(id), /the build has not finished/);
  const folder = path.join(dir, 'checkpoints', 'cp-000002');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'manifest.json'), JSON.stringify({ ...FINAL, keep: true, depth: 3 }));
  await completeFromFinal(id);
  const manifest = JSON.parse(await readFile(path.join(dir, 'run.json'), 'utf8'));
  assert.equal(manifest.achieved.depth, 3);
  assert.equal(manifest.snapshot.checkpoint, 2);
});

test('a final checkpoint with operations missing from the series is refused', () => {
  assert.throws(() => achievedFrom(FINAL, [{ type: 'op', index: 0, kind: 'initial' }]), /1 operation\(s\).*2/);
});

test('the manifest is completed after recovery and before anything is measured', async () => {
  const calls = [];
  const names = ['recover', 'complete', 'open', 'markDirty', 'destructive', 'restoreFinal', 'markClean', 'readOnly'];
  await measureSteps(Object.fromEntries(names.map((name) => [name, async () => calls.push(name)])));
  assert.deepEqual(calls, names);
});

/** The production guard (its own interval) on an injected clock, with the listener replaced after the pin. */
function replacedEndpoint() {
  const state = { now: 0, identity: { id: 'c1', startedAt: 't1' }, inspections: 0 };
  const inspectIdentity = async () => {
    state.inspections += 1;
    return state.identity;
  };
  const guard = endpointGuard({ inspectIdentity, clock: () => state.now });
  guard.pin(state.identity, 0);
  state.identity = { id: 'c2', startedAt: 't2' };
  return { state, guard };
}

test('the production guard lets requests pass inside its one-second window and refuses after it', async () => {
  assert.equal(ENDPOINT_TTL_MS, 1000);
  const { state, guard } = replacedEndpoint();
  state.now = 999;
  await guard.check();
  assert.equal(state.inspections, 0, 'inside the window a replacement is not noticed');
  state.now = 1000;
  await assert.rejects(guard.check(), /replaced/);
});

test('the check before each operation ignores the window', async () => {
  const { state, guard } = replacedEndpoint();
  state.now = 1;
  await assert.rejects(guard.check({ fresh: true }), /replaced/);
});

test('the window counts from the start of an inspection, not from its answer', async () => {
  const state = { now: 0, inspections: 0 };
  const identity = { id: 'c1', startedAt: 't1' };
  const inspectIdentity = async () => {
    state.inspections += 1;
    state.now += 600;
    return identity;
  };
  const guard = endpointGuard({ inspectIdentity, clock: () => state.now });
  guard.pin(identity, 0);
  state.now = 1000;
  await guard.check();
  state.now = 2000;
  await guard.check();
  assert.equal(state.inspections, 2);
});

/** Series and phase reports of 40 operations; only `step` has a phase that grows with depth squared. */
function growthOf(step) {
  const series = [];
  const phases = [];
  for (let index = 0; index < 40; index++) {
    const depth = index + 10;
    series.push({ type: 'op', index, adjacent: false, depthBefore: depth });
    for (const name of ['sync', 'preview', 'publish']) {
      const totalMs = name === step ? depth * depth : depth;
      const report = { index, step: name, rootName: `foliwake.operation.${name}`, incomplete: false };
      phases.push({ ...report, phases: { [`${name}.work`]: { totalMs } } });
    }
  }
  return { series, phases };
}

for (const step of ['sync', 'preview', 'publish']) {
  test(`the build flags a ${step} phase that grows faster than depth, and only it`, () => {
    const { series, phases } = growthOf(step);
    const flags = phaseFlags(series, phases);
    assert.deepEqual(
      flags.map((flag) => [flag.step, flag.phase]),
      [[step, `${step}.work`]],
    );
  });
}
