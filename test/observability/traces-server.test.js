// Traces of a server command (`foliwake admin`, which returns from run() once its listeners start):
// it goes on exporting the spans of its work after the start and flushes them when SIGTERM stops it.
// Its sign-in path (better-auth) loads no OpenTelemetry module when traces are off.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { installAdminPlugins, folderSite, signIn, startAdmin, tempProject, writeConfig } from '../admin/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';
import { otlpReceiver } from './otlp-receiver.js';
import { openTelemetryModules, writeResolveHook } from './resolve-hook.js';

const projects = [];

async function adminProject() {
  const project = await tempProject(['alpha']);
  projects.push(project);
  await writeConfig(project.file, { version: 1, listeners: { livePort: 18382, previewPort: 18383 }, sites: [folderSite('alpha')] });
  return project;
}

after(async () => {
  for (const project of projects) await rm(project.dir, { recursive: true, force: true });
});

test('admin: spans of work after the start are exported, and flushed when SIGTERM stops it (exit 0, also with a second SIGTERM)', async () => {
  const project = await adminProject();
  const collector = await otlpReceiver();
  const admin = await startAdmin(project.file, { env: { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url } });
  try {
    // Well after run() returned: the export must still be on.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const owner = await signIn(admin);
    const revoked = await owner.post('/api/rpc/account.keys.revokeAll', {});
    assert.equal(revoked.status, 200, revoked.text);
  } finally {
    // Twice: the second signal, while the first one's stop and flush run, must not end the process.
    admin.child.kill('SIGTERM');
    admin.child.kill('SIGTERM');
    assert.equal(await admin.stop(), 0, admin.stderr);
    await collector.close();
  }
  const names = collector.names();
  assert.ok(names.includes('foliwake.account.keys.revoke-all'), `the mutation's trace was flushed at SIGTERM: ${names.join(', ')}`);
  assert.doesNotMatch(admin.stderr, /Traces/, 'no export warning');
});

const storeReachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const storeSkip = process.env.FOLIWAKE_SKIP_STORE === '1' || !storeReachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;

test('admin: SIGTERM while a dashboard job runs waits for that job, then flushes its trace, then exits 0 (SeaweedFS)', { skip: storeSkip }, async () => {
  const project = await makeProject({ ids: ['b'] });
  projects.push({ dir: project.root });
  const registry = await installAdminPlugins(project.root);
  const config = JSON.parse(await readFile(project.file, 'utf8'));
  // A preview that syncs a source first whose scan never answers: the sync deadline (3 s) ends the job.
  config.sites = config.sites.map((site) => ({
    ...site,
    sources: [
      { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: site.sources[0].settings.root } },
      { id: 'slow', plugin: 'fixture-hang', owns: ['/slow'], settings: { marker: './slow-marker.txt' } },
    ],
  }));
  await writeFile(project.file, JSON.stringify(config, null, 2));
  const collector = await otlpReceiver();
  const admin = await startAdmin(project.file, { env: { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, FOLIWAKE_PLUGINS: registry, FOLIWAKE_ADMIN_SYNC_TIMEOUT_MS: '3000' } });
  let exit;
  try {
    const owner = await signIn(admin);
    const started = await owner.post('/api/sites/b/preview', { syncFirst: ['slow'] });
    assert.equal(started.status, 202, started.text);
    // The job runs: the plugin's scan has begun.
    const startedFile = path.join(project.root, 'slow-marker.txt.started');
    for (const deadline = Date.now() + 20_000; !(await readFile(startedFile).catch(() => null)); ) {
      if (Date.now() > deadline) throw new Error('the job never started its scan');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    exit = await admin.stop(); // SIGTERM with the job still running
  } finally {
    await collector.close();
  }
  assert.equal(exit, 0, admin.stderr);
  const names = collector.names();
  assert.ok(names.includes('foliwake.admin.preview'), `the job ended before the exit and its trace was flushed: ${names.join(', ')}`);
  assert.match(await readFile(path.join(project.root, 'slow-marker.txt'), 'utf8'), /^aborted /, 'the job ran to its own end (the sync deadline)');
});

test('admin without the environment: signing in and calling core loads no OpenTelemetry module', async () => {
  const project = await adminProject();
  const hook = path.join(project.dir, 'record-resolve.mjs');
  const seen = path.join(project.dir, 'resolved.json');
  await writeResolveHook(hook, seen);
  const admin = await startAdmin(project.file, { env: { OTEL_EXPORTER_OTLP_ENDPOINT: '', NODE_OPTIONS: `--import=${hook}` } });
  try {
    const owner = await signIn(admin);
    assert.equal((await owner.get('/api/session')).status, 200);
    assert.equal((await owner.post('/api/rpc/account.keys.revokeAll', {})).status, 200);
  } finally {
    assert.equal(await admin.stop(), 0, admin.stderr);
  }
  const urls = JSON.parse(await readFile(seen, 'utf8'));
  assert.ok(urls.some((url) => url.includes('/better-auth/')), 'the hook saw the sign-in code load');
  assert.deepEqual(openTelemetryModules(urls), []);
});
