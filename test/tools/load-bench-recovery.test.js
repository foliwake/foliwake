// The load-test bench, review round 2 (tools/bench): ownership of directly inspected volumes, recovery that
// restores before anything starts, the writer check of every stored operation, reserved media that must be
// present and byte-correct, and plans that keep the requested operation mix.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { recoverOffline } from '../../tools/bench/lib/build.mjs';
import { walkProblems } from '../../tools/bench/lib/checkpoint.mjs';
import { generatePlan } from '../../tools/bench/lib/generate.mjs';
import { correct, resolveKeys } from '../../tools/bench/lib/keys.mjs';
import { resourceProblems } from '../../tools/bench/lib/ownership.mjs';

const BENCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools/bench');
const profileOf = (name) => JSON.parse(readFileSync(path.join(BENCH, 'profiles', `${name}.json`), 'utf8'));
const RUN = { id: 'r1' };
const LABELS = { 'dev.foliwake.bench.run': 'r1' };

function resources() {
  const volume = { Name: 'foliwake-bench-r1_data', Labels: LABELS };
  const mounts = [{ Type: 'volume', Name: 'foliwake-bench-r1_data', Destination: '/data' }];
  const service = { Name: '/foliwake-bench-r1-foliwake-1', Config: { Labels: LABELS }, Mounts: mounts };
  return { containers: [service], volumes: [volume], service, dataVolume: volume, jaegerVolume: null };
}

test('a data volume, service or Jaeger volume found by name must carry the run label too', () => {
  assert.deepEqual(resourceProblems(RUN, resources()), []);
  const recreated = resources();
  recreated.volumes = [];
  recreated.dataVolume = { Name: 'foliwake-bench-r1_data', Labels: {} };
  assert.equal(resourceProblems(RUN, recreated).length, 1);
  const foreignService = resources();
  foreignService.containers = [];
  foreignService.service = { ...foreignService.service, Config: { Labels: {} } };
  assert.equal(resourceProblems(RUN, foreignService).length, 1);
  const jaeger = resources();
  jaeger.jaegerVolume = { Name: 'foliwake-bench-r1_jaeger-data', Labels: {} };
  assert.equal(resourceProblems(RUN, jaeger).length, 1);
});

test('recovery after an unclean stop restores before anything starts; a clean stop only starts', async () => {
  const calls = [];
  const deps = {
    checkpoints: async () => [{ index: 3, offsets: { series: 0, phases: 0 } }],
    readState: async () => ({ running: true }),
    checkOffsets: async () => calls.push('offsets'),
    restore: async () => calls.push('restore'),
    ensureRunning: async () => calls.push('start'),
  };
  const last = await recoverOffline({ run: {}, files: {}, site: 'bench' }, deps);
  assert.equal(last.index, 3);
  assert.deepEqual(calls, ['offsets', 'restore']);
  calls.length = 0;
  await recoverOffline(
    { run: {}, files: {} },
    { ...deps, readState: async () => ({ running: false, cleanStopAt: 3 }) },
  );
  assert.deepEqual(calls, ['offsets', 'start']);
});

test('a snapshot holding any unfinished stored operation or pending delivery is refused', () => {
  const walk = {
    live: { depth: 5, ref: { generation: 5, site_release: 'sr_a' }, head: { pages: 1 } },
    preview: { site_release: 'sr_p' },
    writers: { coreUnfinished: 0, coreDeliveryPending: 0, publisherUnfinished: 0, invalidationsPending: 0 },
  };
  const expected = { depth: 5, livePages: 1 };
  assert.deepEqual(walkProblems(walk, expected), []);
  for (const name of Object.keys(walk.writers)) {
    assert.equal(walkProblems({ ...walk, writers: { ...walk.writers, [name]: 1 } }, expected).length, 1, name);
  }
  assert.equal(walkProblems({ ...walk, writers: undefined }, expected).length, 1, 'a walk without the check');
});

test('every reserved key is required; an image must be the bytes its address names', () => {
  const plan = generatePlan(profileOf('small'), 'keys');
  const media = { 'p00000@1': ['/media/a.png'], 'p00001@3': ['/media/b.png'], 'hd00001@1': ['/media/c.png'] };
  assert.throws(() => resolveKeys({ plan, seed: 'keys', pathOf: new Map() }, [{ media: {} }]), /oldest-only/);
  const bytes = Buffer.from('image bytes');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const key = { name: 'k', path: `/media/${digest}.png`, expect: { status: 200, type: 'image/' } };
  const answer = (body) => ({ status: 200, headers: { 'content-type': 'image/png' }, body });
  assert.ok(correct(key, answer(bytes)));
  assert.ok(!correct(key, answer(Buffer.from('other bytes'))));
  void media;
});

test('plans keep the requested mix and nothing but delivery-neutral work follows the head publish', () => {
  for (const name of ['small', 'medium', 'issue-102']) {
    const profile = profileOf(name);
    for (const seed of ['17', 'a', 'b', 'c', 'd', 'e']) {
      const plan = generatePlan(profile, seed);
      const counts = {};
      for (const op of plan.ops) counts[op.kind] = (counts[op.kind] ?? 0) + 1;
      for (const kind of ['code', 'rollback', 'unpublish', 'preview']) {
        assert.equal(counts[kind], profile.mix[kind], `${name}/${seed}: ${kind}`);
      }
      const head = plan.ops.findIndex((op) => op.event === 'head');
      const after = plan.ops.slice(head + 1).map((op) => op.kind);
      assert.ok(!after.includes('publish') && !after.includes('rollback'), `${name}/${seed}: ${after}`);
    }
  }
});

/** A local HTTP server answering with `handler(req)`: [status, body]; closed after the test. */
async function server(t, handler) {
  const http = await import('node:http');
  const listening = http.createServer((req, res) => {
    const [status, body] = handler(req);
    res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise((resolve) => listening.listen(0, '127.0.0.1', resolve));
  t.after(() => listening.close());
  return listening.address().port;
}

test('a page that must carry an image fails its check when the image is not on the page', async (t) => {
  const { markerOf } = await import('../../tools/bench/lib/content.mjs');
  const { checkOp } = await import('../../tools/bench/lib/checks.mjs');
  const port = await server(t, () => [200, markerOf('a', 2)]);
  const ctx = { port, liveBase: 'http://x', pathOf: new Map([['a', '/a']]), steps: [], imagePages: new Set(['a']) };
  const op = { kind: 'unpublish', expect: { live: false, preview: false, pages: { a: 2 } } };
  const same = { live: { site_release: 'sr_1' }, preview: null };
  const { problems } = await checkOp(ctx, op, same, same, {});
  assert.deepEqual(problems, ['a: its image is not on the page']);
});

test('a code release must be the prepared code at the submitted revision', async () => {
  const { checkOp } = await import('../../tools/bench/lib/checks.mjs');
  const live = (code, revision) => ({
    generation: 2,
    site_release: 'sr_2',
    parent: 'sr_1',
    operation_kind: 'code_release',
    operation: 'op_c',
    code_release: code,
    content_release: 'cr',
    source_revision: revision,
  });
  const before = { live: { ...live('cd_old', null), generation: 1, site_release: 'sr_1' }, preview: { generation: 1 } };
  const ctx = {
    steps: [{ name: 'preview', result: { siteRelease: 'sr_p' } }],
    pathOf: new Map(),
    imagePages: new Set(),
    codeRelease: { codeRelease: 'cd_new', sourceRevision: 'git:abc' },
  };
  const op = {
    kind: 'code',
    expect: { live: true, preview: true, liveKind: 'code_release', depthAfter: 2, pages: {} },
  };
  const after = (code, revision) => ({ live: live(code, revision), preview: { generation: 2, site_release: 'sr_p' } });
  const main = { result: { operationId: 'op_c' } };
  assert.deepEqual((await checkOp(ctx, op, before, after('cd_new', 'git:abc'), main)).problems, []);
  assert.equal((await checkOp(ctx, op, before, after('cd_other', 'git:abc'), main)).problems.length, 1);
  assert.equal((await checkOp(ctx, op, before, after('cd_new', 'git:def'), main)).problems.length, 1);
});

test('a trace fetched before its root arrived is fetched again until the root is there', async (t) => {
  const { phaseReport } = await import('../../tools/bench/lib/traces.mjs');
  const span = (name) => ({
    spanID: name,
    operationName: name,
    duration: 1000,
    startTime: 1,
    tags: [],
    references: [],
  });
  let calls = 0;
  const port = await server(t, () => {
    calls += 1;
    const spans = calls < 2 ? [span('content.render')] : [span('content.render'), span('foliwake.operation.sync')];
    return [200, JSON.stringify({ data: [{ spans }] })];
  });
  const report = await phaseReport(port, 'abc');
  assert.equal(report.rootName, 'foliwake.operation.sync');
  assert.ok(calls >= 2);
});

test('a phase growing faster than depth is flagged; one growing with depth is not', async () => {
  const { phaseGrowthFlags } = await import('../../tools/bench/lib/anomalies.mjs');
  const reports = [];
  for (let index = 0; index < 40; index++) {
    const depth = index + 10;
    const phases = { linear: { totalMs: depth * 2 }, quadratic: { totalMs: depth * depth } };
    reports.push({ index, step: 'publish', rootName: 'foliwake.operation.publish', incomplete: false, phases });
  }
  const flags = phaseGrowthFlags(reports, (index) => index + 10);
  assert.deepEqual(
    flags.map((flag) => flag.phase),
    ['quadratic'],
  );
  assert.deepEqual(
    phaseGrowthFlags(reports, () => null),
    [],
    'adjacent operations are left out',
  );
});

test('a plan whose operation counts differ from the profile is refused', async () => {
  const { checkMix } = await import('../../tools/bench/lib/generate.mjs');
  const profile = { name: 'p', mix: { rollback: 2, code: 1 } };
  checkMix(profile, [{ kind: 'rollback' }, { kind: 'rollback' }, { kind: 'code' }, { kind: 'publish' }]);
  assert.throws(() => checkMix(profile, [{ kind: 'rollback' }, { kind: 'code' }, { kind: 'publish' }]), /1 rollback/);
});

test('checkpoint-adjacent operations do not raise a phase-growth flag', async () => {
  const { phaseGrowthFlags } = await import('../../tools/bench/lib/anomalies.mjs');
  const reports = [];
  for (let index = 0; index < 40; index++) {
    const spike = index >= 30 && index % 2 === 0 ? 1e6 : 10;
    const phases = { steady: { totalMs: 10 }, cold: { totalMs: spike } };
    reports.push({ index, step: 'publish', rootName: 'foliwake.operation.publish', incomplete: false, phases });
  }
  const depthOf = (index) => (index >= 30 && index % 2 === 0 ? null : index + 10);
  assert.deepEqual(phaseGrowthFlags(reports, depthOf), []);
});

test('a failed warm-up answer fails the warm scenario', async () => {
  const { failuresOf } = await import('../../tools/bench/lib/measure.mjs');
  const right = { correct: true };
  const D = {
    warmUp: [{ correct: false }],
    warm: { k: [right] },
    concurrency: [{ samples: [right] }],
    openLoop: { samples: [right] },
    bursts: { oneKey: { samples: [right] }, distinctKeys: { samples: [right] } },
  };
  assert.deepEqual(failuresOf({ A: [right], C: [right], D, E: [right] }), { 'D.warmUp': 1 });
});
