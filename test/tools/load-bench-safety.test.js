// The load-test bench's safety and correctness guards (tools/bench), without Docker: the controlled
// environment, the resolved Compose configuration, resource ownership and the endpoint check, the two-layer
// writer fence, the run lock, atomic state and series offsets, the archive walk check, rollback no-ops,
// trace roots and counters, scenario correctness, expected-effect checks, export secrecy and URL redaction.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import { readJsonOr, writeJsonAtomic } from '../../tools/bench/lib/atomic.mjs';
import { checkOffsets, cleanAt, readState } from '../../tools/bench/lib/build.mjs';
import { walkProblems } from '../../tools/bench/lib/checkpoint.mjs';
import { checkOp } from '../../tools/bench/lib/checks.mjs';
import { configProblems } from '../../tools/bench/lib/compose.mjs';
import { markerOf } from '../../tools/bench/lib/content.mjs';
import { OUT } from '../../tools/bench/lib/context.mjs';
import { fetchKey } from '../../tools/bench/lib/delivery.mjs';
import { baseEnv, isLocalEndpoint } from '../../tools/bench/lib/docker.mjs';
import { exportRun } from '../../tools/bench/lib/export.mjs';
import { fenceProblems } from '../../tools/bench/lib/fence.mjs';
import { generatePlan } from '../../tools/bench/lib/generate.mjs';
import { redacted } from '../../tools/bench/lib/http.mjs';
import { failuresOf } from '../../tools/bench/lib/measure.mjs';
import { endpointProblems, markerProblems, resourceProblems } from '../../tools/bench/lib/ownership.mjs';
import * as model from '../../tools/bench/lib/plan-model.mjs';
import { RunBusy, withRunLock } from '../../tools/bench/lib/run-lock.mjs';
import { summarize } from '../../tools/bench/lib/traces.mjs';

const BENCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools/bench');
const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));
const tempDir = async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bench-safety-'));
  dirs.push(dir);
  return dir;
};

const RUN = { id: 'r1', port: 18610, jaegerPort: 18611, origin: 'http://localhost:18610', image: { id: 'sha256:aa' } };
const LABELS = { 'dev.foliwake.bench.run': 'r1' };

test('Docker sees no inherited FOLIWAKE_, COMPOSE_ or DOCKER_ variable; only a unix socket is local', () => {
  const env = baseEnv({
    PATH: '/bin',
    HOME: '/h',
    FOLIWAKE_BIND: '0.0.0.0',
    DOCKER_HOST: 'tcp://x',
    COMPOSE_FILE: 'y',
  });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h' });
  assert.ok(isLocalEndpoint('unix:///var/run/docker.sock'));
  assert.ok(!isLocalEndpoint('tcp://10.0.0.1:2376'));
  assert.ok(!isLocalEndpoint('ssh://host'));
});

function goodConfig() {
  const ports = (published) => [{ host_ip: '127.0.0.1', target: 1, published: String(published) }];
  return {
    name: 'foliwake-bench-r1',
    services: {
      foliwake: {
        image: 'sha256:aa',
        ports: ports(18610),
        labels: LABELS,
        environment: { FOLIWAKE_PUBLIC_ORIGIN: RUN.origin },
      },
      jaeger: { ports: ports(18611), labels: LABELS },
    },
  };
}

test('the resolved Compose configuration must be the run’s: image, loopback ports, origin, labels', () => {
  assert.deepEqual(configProblems(RUN, goodConfig()), []);
  const exposed = goodConfig();
  exposed.services.foliwake.ports[0].host_ip = '0.0.0.0';
  assert.equal(configProblems(RUN, exposed).length, 1);
  const otherImage = goodConfig();
  otherImage.services.foliwake.image = 'foliwake:other';
  assert.equal(configProblems(RUN, otherImage).length, 1);
  const otherPort = goodConfig();
  otherPort.services.jaeger.ports[0].published = '16686';
  assert.equal(configProblems(RUN, otherPort).length, 1);
});

function resources() {
  const volume = { Name: 'foliwake-bench-r1_data', Labels: LABELS };
  const mounts = [{ Type: 'volume', Name: 'foliwake-bench-r1_data', Destination: '/data' }];
  const service = { Name: '/foliwake-bench-r1-foliwake-1', Config: { Labels: LABELS }, Mounts: mounts };
  return { containers: [service], volumes: [volume], service, dataVolume: volume };
}

test('ownership: the marker, every label and the service’s data mount', () => {
  assert.deepEqual(markerProblems(RUN, { run: 'r1', project: 'foliwake-bench-r1' }), []);
  assert.equal(markerProblems(RUN, { run: 'r2', project: 'foliwake-bench-r1' }).length, 1);
  assert.equal(markerProblems(RUN, null).length, 1);
  assert.deepEqual(resourceProblems(RUN, resources()), []);
  const foreign = resources();
  foreign.volumes.push({ Name: 'foliwake-bench-r1_extra', Labels: {} });
  assert.equal(resourceProblems(RUN, foreign).length, 1);
  const otherMount = resources();
  otherMount.service.Mounts[0].Name = 'someone-elses';
  assert.equal(resourceProblems(RUN, otherMount).length, 1);
  const recreated = resources();
  recreated.dataVolume = null;
  assert.equal(resourceProblems(RUN, recreated).length, 1);
  assert.deepEqual(resourceProblems(RUN, { ...recreated, service: null }, { complete: false }), []);
});

test('the token goes only to the run’s own running container on its loopback port', () => {
  const service = {
    State: { Running: true },
    Config: { Labels: LABELS },
    NetworkSettings: { Ports: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '18610' }] } },
  };
  assert.deepEqual(endpointProblems(RUN, service), []);
  assert.equal(endpointProblems(RUN, { ...service, State: { Running: false } }).length, 1);
  assert.equal(endpointProblems(RUN, null).length, 1);
  const otherPort = {
    ...service,
    NetworkSettings: { Ports: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '1' }] } },
  };
  assert.equal(endpointProblems(RUN, otherPort).length, 1);
});

test('the fence refuses every unfinished publisher state, core work and pending delivery', () => {
  const ok = { operations: [{ operation_id: 'op_1', state: 'done' }], pendingInvalidations: 0 };
  assert.deepEqual(fenceProblems(ok, [{ id: 'co_1', state: 'succeeded' }]), []);
  for (const state of ['requested', 'prepared', 'commit_pending', 'commit_unknown', 'rebasing', 'committed']) {
    const status = { operations: [{ operation_id: 'op_1', state }], pendingInvalidations: 0 };
    assert.equal(fenceProblems(status, []).length, 1, state);
  }
  for (const state of ['queued', 'running', 'unknown'])
    assert.equal(fenceProblems(ok, [{ id: 'co', state }]).length, 1);
  const delivering = [{ id: 'co', state: 'succeeded', delivery: { state: 'pending' } }];
  assert.equal(fenceProblems(ok, delivering).length, 1);
  assert.equal(fenceProblems({ ...ok, pendingInvalidations: 2 }, []).length, 1);
});

test('one command per run; the lock ends with its holder’s process', async () => {
  const dir = await tempDir();
  let release;
  let held;
  const holdingNow = new Promise((resolve) => (held = resolve));
  const holding = withRunLock(dir, 'first', () => {
    held();
    return new Promise((resolve) => (release = resolve));
  });
  await holdingNow;
  await assert.rejects(
    withRunLock(dir, 'second', async () => {}),
    RunBusy,
  );
  release();
  await holding;
  await withRunLock(dir, 'third', async () => {});
  const lockModule = path.join(BENCH, 'lib/run-lock.mjs');
  const script = [
    `import { withRunLock } from ${JSON.stringify(lockModule)};`,
    `await withRunLock(${JSON.stringify(dir)}, 'x', () => {`,
    "  console.log('held');",
    '  return new Promise(() => setInterval(() => {}, 1000));',
    '});',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  await assert.rejects(
    withRunLock(dir, 'while held', async () => {}),
    RunBusy,
  );
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  await withRunLock(dir, 'after the holder died', async () => {});
});

test('state is published atomically; malformed state is an unclean stop; short series are refused', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'state.json');
  await writeJsonAtomic(file, { running: false, cleanStopAt: 4 });
  assert.ok(cleanAt(await readState(file), { index: 4 }));
  assert.ok(!(await readdir(dir)).some((name) => name.endsWith('.tmp')));
  await writeJsonAtomic(file, { running: true, cleanStopAt: 4 });
  assert.ok(!cleanAt(await readState(file), { index: 4 }), 'a build still marked running is not clean');
  await writeFile(file, '{"running": fal');
  assert.ok(!cleanAt(await readState(file), { index: 4 }));
  assert.equal(await readJsonOr(path.join(dir, 'missing.json'), 'fallback'), 'fallback');
  const files = { series: path.join(dir, 's.jsonl'), phases: path.join(dir, 'p.jsonl') };
  await writeFile(files.series, 'x'.repeat(10));
  await writeFile(files.phases, '');
  await checkOffsets(files, { series: 10, phases: 0 });
  await assert.rejects(checkOffsets(files, { series: 11, phases: 0 }), /shorter than its checkpoint offset/);
});

test('a snapshot or a restore is refused unless the walk matches the plan and the manifest', () => {
  const walk = {
    live: { depth: 5, ref: { generation: 5, site_release: 'sr_a' }, head: { pages: 10 } },
    preview: { site_release: 'sr_p' },
    writers: { coreUnfinished: 0, coreDeliveryPending: 0, publisherUnfinished: 0, invalidationsPending: 0 },
  };
  assert.deepEqual(walkProblems(walk, { depth: 5, livePages: 10, preview: true }), []);
  assert.equal(walkProblems(walk, { depth: 6, livePages: 10 }).length, 2);
  assert.equal(walkProblems(walk, { depth: 5, livePages: 9 }).length, 1);
  assert.equal(walkProblems(walk, { depth: 5, livePages: 10, liveRelease: 'sr_b' }).length, 1);
  assert.equal(walkProblems({ ...walk, preview: null }, { depth: 5, livePages: 10, preview: true }).length, 1);
});

test('no planned rollback returns to a state equal to live (the engine would answer a no-op)', () => {
  for (const name of ['small', 'medium', 'issue-102']) {
    const profile = JSON.parse(readFileSync(path.join(BENCH, 'profiles', `${name}.json`), 'utf8'));
    for (const seed of ['a', 'b', 'c']) {
      const plan = generatePlan(profile, seed);
      const state = model.newModel(plan.pages);
      for (const op of plan.ops) {
        if (op.kind === 'rollback') assert.ok(!model.sameAsLive(state, op.rollbackTo), `${name}/${seed}/${op.index}`);
        replay(state, op);
      }
    }
  }
});

function replay(state, op) {
  model.applyEdits(state, op.edits ?? []);
  if (op.publish) model.publishPages(state, op.publish);
  if (op.unpublish) model.unpublishPages(state, op.unpublish);
  if (op.kind === 'rollback') model.rollbackTo(state, op.rollbackTo);
  if (op.kind === 'code') state.codeRev = op.codeRev;
  if (op.expect.live) model.recordLive(state, op.index);
}

test('the phase report takes the named operation root, its counters and dropped spans', () => {
  const span = (id, name, parent, tags = []) => ({
    spanID: id,
    operationName: name,
    duration: 2000,
    startTime: 5_000_000,
    tags,
    references: parent ? [{ refType: 'CHILD_OF', spanID: parent }] : [],
  });
  const orphan = span('x', 'content.render', 'missing');
  const root = span('r', 'foliwake.operation.publish', null, [
    { key: 'foliwake.store.requests', value: 7 },
    { key: 'foliwake.spans.dropped', value: 3 },
  ]);
  const report = summarize({ spans: [orphan, root] });
  assert.equal(report.rootName, 'foliwake.operation.publish');
  assert.equal(report.counters['foliwake.store.requests'], 7);
  assert.equal(report.dropped, 3);
  assert.equal(report.incomplete, true);
  assert.equal(summarize({ spans: [orphan] }).rootName, null);
});

test('a failed request is a wrong answer; any wrong answer fails its scenario', async () => {
  const failed = await fetchKey({ port: 9, liveBase: 'http://bench.live.localhost:9' }, { name: 'k', path: '/' });
  assert.equal(failed.correct, false);
  const right = { correct: true };
  const empty = { warm: { k: [right] }, concurrency: [{ samples: [right] }], openLoop: { samples: [right] } };
  const bursts = { oneKey: { samples: [right] }, distinctKeys: { samples: [right] } };
  assert.deepEqual(failuresOf({ A: [right], C: [right], D: { ...empty, bursts }, E: [right] }), {});
  const wrongBursts = { ...bursts, oneKey: { samples: [failed] } };
  const wrong = { A: [{ correct: false }], C: [failed], D: { ...empty, bursts: wrongBursts }, E: [failed] };
  assert.deepEqual(failuresOf(wrong), { A: 1, C: 1, 'D.bursts': 1, E: 1 });
});

/** A fake live origin: `pages` maps a path to [status, body]. */
async function fakeOrigin(pages) {
  const server = http.createServer((req, res) => {
    const [status, body] = pages[req.url] ?? [404, 'no'];
    res.writeHead(status).end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => server.close());
  return server.address().port;
}

test('expected effects: live advance, parent, kind, preview identity and page revisions are all checked', async () => {
  const port = await fakeOrigin({ '/a': [200, markerOf('a', 2)], '/b': [200, markerOf('b', 1)] });
  const pathOf = new Map([
    ['a', '/a'],
    ['b', '/b'],
  ]);
  const steps = [{ name: 'preview', result: { siteRelease: 'sr_p2' } }];
  const ctx = {
    port,
    liveBase: 'http://bench.live.localhost',
    pathOf,
    steps,
    liveOf: new Map(),
    imagePages: new Set(),
  };
  const live = (generation, release, parent) => ({
    generation,
    site_release: release,
    parent,
    code_release: 'cd',
    content_release: 'cr',
  });
  const before = { live: live(3, 'sr_3', 'sr_2'), preview: { generation: 1, site_release: 'sr_p1' } };
  const good = {
    live: { ...live(4, 'sr_4', 'sr_3'), operation_kind: 'content_publish', operation: 'op_x' },
    preview: { generation: 2, site_release: 'sr_p2' },
  };
  const op = {
    kind: 'publish',
    expect: { live: true, preview: true, liveKind: 'content_publish', depthAfter: 4, pages: { a: 2 } },
  };
  const main = { result: { operationId: 'op_x' } };
  assert.deepEqual((await checkOp(ctx, op, before, good, main)).problems, []);
  const stale = { ...op, expect: { ...op.expect, pages: { a: 3, b: 0 } } };
  assert.equal((await checkOp(ctx, stale, before, good, main)).problems.length, 2);
  const notMoved = { ...good, live: before.live };
  assert.ok((await checkOp(ctx, op, before, notMoved, main)).problems.length >= 3);
  const wrongParent = { ...good, live: { ...good.live, parent: 'sr_1' } };
  assert.equal((await checkOp(ctx, op, before, wrongParent, main)).problems.length, 1);
  const otherPreview = { ...good, preview: { generation: 3, site_release: 'sr_p9' } };
  assert.equal((await checkOp(ctx, op, before, otherPreview, main)).problems.length, 2);
});

test('export copies results only: never snapshots, the project, the token or the compose environment', async () => {
  const id = `test-export-${process.pid}`;
  const dir = path.join(OUT, id);
  dirs.push(dir);
  await mkdir(path.join(dir, 'secrets'), { recursive: true });
  await mkdir(path.join(dir, 'checkpoints', 'cp-000000'), { recursive: true });
  for (const name of [
    'run.json',
    'report.md',
    'series.jsonl',
    'compose.env',
    'secrets/token',
    'checkpoints/cp-000000/data.tar',
  ]) {
    await writeFile(path.join(dir, name), '{}');
  }
  const to = await tempDir();
  await exportRun(id, to);
  assert.deepEqual((await readdir(path.join(to, id))).sort(), ['report.md', 'run.json', 'series.jsonl']);
});

test('printed URLs carry no query and no secret-bearing path', () => {
  assert.equal(redacted('http://localhost:1/auth/magic?token=abc'), 'http://localhost:1/<redacted>');
  assert.equal(redacted('http://localhost:1/device?code=ABCD'), 'http://localhost:1/<redacted>');
  assert.equal(redacted('http://bench.live.localhost:1/s00/p1?x=1'), 'http://bench.live.localhost:1/s00/p1');
});
