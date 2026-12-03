// Traces of `foliwake server` (the one port the Docker image runs): SIGTERM while a dashboard job
// runs waits for that job, then flushes its trace, then exits 0 (src/cli/signal-stop.ts), as
// `foliwake admin` does (traces-server.test.js). SeaweedFS: one fresh test bucket.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { installAdminPlugins } from '../admin/helpers.js';
import { REPO, commitCode, gitInit } from '../publish/helpers.js';
import { request, signInWithLink, waitReady } from '../server/one-port-flow.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { otlpReceiver } from './otlp-receiver.js';

const CLI = path.join(REPO, 'src/cli/foliwake.js');
const s3 = await s3Environment();
const cleanups = [];

after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/** Waits until `file` exists. */
async function waitForFile(file, what) {
  for (const deadline = Date.now() + 30_000; !(await readFile(file).catch(() => null)); ) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('foliwake server: SIGTERM while a dashboard job runs waits for that job, then flushes its trace, then exits 0 (SeaweedFS)', { skip: s3.skip || s3.unreachable || false }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-one-port-traces-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const bucket = await createTestBucket(s3);
  cleanups.push(() => bucket.cleanup());
  const registry = await installAdminPlugins(dir);
  const data = path.join(dir, 'data');
  const port = await freePort();
  const collector = await otlpReceiver();
  cleanups.push(() => collector.close());
  const env = { ...process.env, NODE_NO_WARNINGS: '1', FOLIWAKE_DATA_DIR: data, FOLIWAKE_PORT: String(port), FOLIWAKE_OWNER_EMAIL: 'owner@example.com', FOLIWAKE_PLUGINS: registry, FOLIWAKE_ADMIN_SYNC_TIMEOUT_MS: '3000', OTEL_EXPORTER_OTLP_ENDPOINT: collector.url };
  for (const name of ['FOLIWAKE_CONFIG', 'FOLIWAKE_PUBLIC_ORIGIN', 'FOLIWAKE_STORAGE_ENDPOINT', 'FOLIWAKE_AUTH_SECRET']) delete env[name];
  let output = '';
  const child = spawn(process.execPath, [CLI, 'server'], { env });
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const target = { origin: `http://localhost:${port}`, port, ownerEmail: 'owner@example.com', logs: async () => output };

  const session = await signInWithLink(target, await waitReady(target));
  const csrf = JSON.parse((await request(port, `${target.origin}/api/session`, { headers: { cookie: session } })).body).csrf;
  const post = async (url, body) => {
    const headers = { cookie: session, origin: target.origin, 'x-foliwake-csrf': csrf, 'content-type': 'application/json' };
    const response = await request(port, `${target.origin}${url}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
    return { status: response.status, json: response.body ? JSON.parse(response.body) : null, text: response.body };
  };

  // A site whose one source never answers a scan: a preview that syncs it first runs until the 3 s sync deadline.
  const code = path.join(data, 'code-slow');
  for (const sub of ['components', 'scripts', 'styles']) await cp(path.join(REPO, sub), path.join(code, sub), { recursive: true });
  gitInit(code);
  commitCode(code, 'slow site code');
  const configRevision = JSON.parse((await request(port, `${target.origin}/api/project`, { headers: { cookie: session } })).body).revision;
  const draft = await post('/api/drafts', {
    name: 'Slow site',
    stage: 'preview',
    site: {
      id: 'slow',
      code: { root: './code-slow', repository: null },
      sources: [{ id: 'slow', plugin: 'fixture-hang', owns: ['/'], settings: { marker: './slow-marker.txt' } }],
      storage: { endpoint: bucket.config.endpoint, bucket: bucket.bucket },
      stateDir: './state-slow',
      liveHosts: ['slow.localhost'],
      previewBaseHost: 'preview.slow.localhost',
    },
  });
  assert.equal(draft.status, 201, draft.text);
  const finalized = await post(`/api/drafts/${draft.json.id}/finalize`, { revision: draft.json.revision, configRevision });
  assert.equal(finalized.status, 200, finalized.text);
  const initialized = await post('/api/sites/slow/initialize');
  assert.equal(initialized.status, 200, initialized.text);
  const started = await post('/api/sites/slow/preview', { syncFirst: ['slow'] });
  assert.equal(started.status, 202, started.text);
  await waitForFile(path.join(data, 'slow-marker.txt.started'), 'the job scan');

  child.kill('SIGTERM'); // the job is still running
  child.kill('SIGTERM'); // a second signal while it stops is ignored
  assert.deepEqual(await exited, { code: 0, signal: null }, output);
  assert.ok(collector.names().includes('foliwake.admin.preview'), `the job ended before the exit and its trace was flushed: ${collector.names().join(', ')}`);
  assert.match(await readFile(path.join(data, 'slow-marker.txt'), 'utf8'), /^aborted /, 'the job ran to its own end (the sync deadline)');
});
