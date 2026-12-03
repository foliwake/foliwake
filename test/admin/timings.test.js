// Speed work package W0: opt-in timings of dashboard jobs (FOLIWAKE_ADMIN_TIMINGS_DIR).
// - Off (the default) and on give the SAME job states, messages, steps, progress and results.
// - On: one report per job, isolated between overlapping jobs, also for failed jobs; no
//   secret, path or content enters it; an unwritable directory is a warning only.
// Unit level: the engine call is replaced through the `contentOperation` seam, and it opens
// phases of its own to show they land in the right job's report.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { Operations } from '../../dist/admin/operations.js';
import { PublishError } from '../../dist/publish/errors.js';
import { configureLogging } from '../../dist/observability/logging.js';
import { phase } from '../../dist/observability/timings.js';

const SECRET = 'admin-timings-secret-6b1c';
const SITE = {
  id: 's',
  codeRoot: path.join(os.homedir(), 'sites', SECRET),
  stateDir: path.join(os.homedir(), 'sites', SECRET, '.foliwake'),
  contentRoot: path.join(os.homedir(), 'sites', SECRET, 'content'),
  store: { bucket: 'demo-bucket', endpoint: 'http://127.0.0.1:9' },
  cache: {},
  sources: [],
};
const EXPECT = { preview: `sr_${'a'.repeat(32)}` };
const result = (kind) => ({ result: { operationId: `op_${'c'.repeat(32)}`, kind, state: 'committed', generation: 2, siteRelease: `sr_${'b'.repeat(32)}` }, inputs: {}, warnings: [] });

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-admin-timings-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const settled = (job, ms = 5000) =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => (job.state !== 'running' ? resolve(job) : Date.now() - started > ms ? reject(new Error(`job still running: ${JSON.stringify(job)}`)) : setTimeout(poll, 5));
    poll();
  });

// An engine stand-in: progress events like the publisher's, one nested phase, then a result or a coded failure.
function engine({ fail = false } = {}) {
  return async (_site, request) => {
    for (const stage of ['validating', 'preparing-images', 'uploading', 'committing', ...(fail ? [] : ['committed'])]) request.onProgress?.({ operationId: `op_${'c'.repeat(32)}`, kind: 'preview', stage, pages: [] });
    await phase('content.open', async () => new Promise((r) => setTimeout(r, 5)));
    if (fail) throw new PublishError('PUBLISH_LIVE_CHANGED', `live changed under ${SITE.codeRoot} (${SECRET})`);
    return result(request.kind === 'publish' ? 'content_publish' : 'preview');
  };
}

// The observable job, without its random ID and timestamps.
const shape = (job) => {
  const { id: _id, startedAt: _s, finishedAt: _f, ...rest } = job;
  // W3: the publication's delivery carries wall-clock times too (committedAt, finalAfter, completedAt).
  if (rest.delivery) rest.delivery = { ...rest.delivery, committedAt: null, finalAfter: null, completedAt: rest.delivery.completedAt === null ? null : 'set' };
  return JSON.parse(JSON.stringify(rest));
};

async function runAll(env, opts) {
  const ops = new Operations({ env, currentConfigDigest: async () => null, contentOperation: engine(opts) });
  const jobs = [ops.startPreview(SITE, { pages: null, syncFirst: [], registry: null }), ops.startPreview(SITE, { pages: ['p1'], syncFirst: [], registry: null }), ops.startPublish(SITE, { pages: ['p1'], expect: EXPECT })];
  for (const job of jobs) await settled(job);
  return jobs;
}

test('timings off and on: identical job states, messages, steps, progress and results (success and failure)', async () => {
  for (const fail of [false, true]) {
    const off = await runAll({}, { fail });
    const reports = path.join(dir, fail ? 'same-fail' : 'same-ok');
    await import('node:fs/promises').then((fs) => fs.mkdir(reports));
    const on = await runAll({ FOLIWAKE_ADMIN_TIMINGS_DIR: reports }, { fail });
    assert.deepEqual(on.map(shape), off.map(shape));
    assert.ok(off.every((j) => j.state === (fail ? 'failed' : 'succeeded')));
  }
});

test('timings on: one report per job, queue wait and engine phases inside it, labels are IDs only', async () => {
  const out = path.join(dir, 'reports');
  await import('node:fs/promises').then((fs) => fs.mkdir(out));
  const ops = new Operations({ env: { FOLIWAKE_ADMIN_TIMINGS_DIR: out }, currentConfigDigest: async () => null, contentOperation: engine() });
  // Overlapping: three jobs queued at once (they run one after another in the site's queue).
  const jobs = [ops.startPreview(SITE, { pages: null, syncFirst: [], registry: null }), ops.startPublish(SITE, { pages: ['p1'], expect: EXPECT }), ops.startPreview(SITE, { pages: ['p2'], syncFirst: [], registry: null })];
  for (const job of jobs) await settled(job);
  await new Promise((r) => setTimeout(r, 50)); // the report is written after the job's last step
  const files = (await readdir(out)).sort();
  assert.equal(files.length, 3, files.join(' '));
  const reports = await Promise.all(files.map(async (f) => ({ file: f, text: await readFile(path.join(out, f), 'utf8') })));
  for (const { file, text } of reports) {
    assert.ok(!text.includes(SECRET) && !text.includes(os.homedir()), `no path or secret in ${file}`);
    const report = JSON.parse(text);
    assert.equal(report.schema, 'foliwake-timings/1');
    const job = jobs.find((j) => file.includes(j.id));
    assert.ok(job, `report ${file} names its job`);
    assert.equal(report.labels.job, job.id);
    assert.equal(report.labels.site, 's');
    assert.equal(report.command, `admin.${job.kind}`);
    // Each report holds exactly its own job's single engine call (isolation).
    const open = report.phases.filter((p) => p.path.endsWith('/content.open'));
    assert.equal(open.length, 1);
    assert.equal(open[0].count, 1);
    if (job.kind === 'preview') assert.ok(report.phases.some((p) => p.path === 'admin.preview/queue.wait'), 'preview: queue wait phase');
    else assert.equal(typeof report.queuedMs, 'number', 'publish: queue wait');
  }
});

test('timings on: a failed job still writes its report; an unwritable directory is only a warning', async () => {
  const out = path.join(dir, 'failed');
  await import('node:fs/promises').then((fs) => fs.mkdir(out));
  const ops = new Operations({ env: { FOLIWAKE_ADMIN_TIMINGS_DIR: out }, currentConfigDigest: async () => null, contentOperation: engine({ fail: true }) });
  const job = await settled(ops.startPublish(SITE, { pages: ['p1'], expect: EXPECT }));
  assert.equal(job.state, 'failed');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await readdir(out)).length, 1);
  // The warning goes to the admin's log category (src/observability/admin.ts): capture its lines.
  const warnings = [];
  configureLogging({ format: 'text', write: (line) => warnings.push(line) });
  try {
    const bad = new Operations({ env: { FOLIWAKE_ADMIN_TIMINGS_DIR: path.join(dir, 'missing', 'nested') }, currentConfigDigest: async () => null, contentOperation: engine() });
    const ok = await settled(bad.startPublish(SITE, { pages: ['p1'], expect: EXPECT }));
    assert.equal(ok.state, 'succeeded');
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    configureLogging();
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /timing report of job job_[0-9a-f]+ could not be written; the job is unaffected/);
});
