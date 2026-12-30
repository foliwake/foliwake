// The trace link through `foliwake server` with traces exported to a local OTLP receiver, every origin
// request sampled and a trace URL template set: the operations the CLI ran through the server record
// their traces, `operation get` prints them with their address, and no public answer of the origin (a
// live page, a missing page, an unknown site) carries a trace ID, in its headers or its body.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { REPO } from '../publish/helpers.js';
import { cliLogin, createSiteWithCli, publishFromProject, request, signInWithLink, waitReady } from '../server/one-port-flow.js';
import { otlpReceiver } from './otlp-receiver.js';

const CLI = path.join(REPO, 'src/cli/foliwake.js');
const TEMPLATE = 'https://traces.example.test/trace/{traceId}';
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

/** This checkout's CLI as the signed-in computer: { code, stdout, stderr }. */
function run(client, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: client.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

test('foliwake server with traces: operations link to their traces; the origin answers carry no trace ID', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-trace-link-server-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'data');
  const port = await freePort();
  const collector = await otlpReceiver();
  cleanups.push(() => collector.close());
  const env = { ...process.env, NODE_NO_WARNINGS: '1', FOLIWAKE_DATA_DIR: data, FOLIWAKE_PORT: String(port), FOLIWAKE_OWNER_EMAIL: 'owner@example.com' };
  for (const name of ['FOLIWAKE_CONFIG', 'FOLIWAKE_PUBLIC_ORIGIN', 'FOLIWAKE_PREVIEW_TOKEN', 'FOLIWAKE_PREVIEW_SECRET', 'MYTEST__PREVIEW_TOKEN', 'FOLIWAKE_STORAGE_ENDPOINT', 'FOLIWAKE_AUTH_SECRET']) delete env[name];
  Object.assign(env, { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url, FOLIWAKE_TRACE_ORIGIN_RATIO: '1', FOLIWAKE_TRACE_URL_TEMPLATE: TEMPLATE });
  let output = '';
  const child = spawn(process.execPath, [CLI, 'server'], { env });
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const target = { origin: `http://localhost:${port}`, port, ownerEmail: 'owner@example.com', logs: async () => output };

  const session = await signInWithLink(target, await waitReady(target));
  const client = await cliLogin(target, session);
  cleanups.push(() => client.close());
  await createSiteWithCli(client);
  await publishFromProject(client);
  const project = path.join(client.home, 'mytest');

  // Public answers of the origin, each a traced request (FOLIWAKE_TRACE_ORIGIN_RATIO=1).
  const answers = [
    await request(port, `http://mytest.live.localhost:${port}/`),
    await request(port, `http://mytest.live.localhost:${port}/no-such-page`),
    await request(port, `http://unknown.live.localhost:${port}/`),
  ];
  assert.equal(answers[0].status, 200, answers[0].body);
  assert.equal(answers[1].status, 404);

  // An operation the executor runs (taking a page that does not exist off live): it records the trace of its own root.
  const unpublished = await run(client, ['page', 'unpublish', 'no-such-page', '--latest-live', '--yes', '--site', 'mytest', '--server', target.origin, '--json'], project);
  assert.ok(JSON.parse(unpublished.stdout).id, unpublished.stdout + unpublished.stderr);
  const listed = await run(client, ['operation', 'list', '--site', 'mytest', '--server', target.origin, '--json'], project);
  assert.equal(listed.code, 0, listed.stderr);
  const operations = JSON.parse(listed.stdout).operations;
  const traced = operations.filter((operation) => operation.trace);
  assert.ok(traced.length >= 1, `an operation with its trace: ${listed.stdout}`);
  for (const { trace } of traced) {
    assert.match(trace.id, /^[0-9a-f]{32}$/);
    assert.equal(trace.url, TEMPLATE.replace('{traceId}', trace.id), 'the address from the server’s template');
  }
  const got = await run(client, ['operation', 'get', traced[0].id, '--site', 'mytest', '--server', target.origin], project);
  assert.equal(got.code, 0, got.stderr);
  assert.match(got.stdout, new RegExp(`^  trace: ${traced[0].trace.id}$`, 'm'));
  assert.match(got.stdout, new RegExp(`^  trace URL: ${TEMPLATE.replace('{traceId}', traced[0].trace.id).replace(/[.]/g, '\\.')}$`, 'm'));

  child.kill('SIGTERM'); // the stop flushes every trace
  assert.deepEqual(await exited, { code: 0, signal: null }, output);
  const originTraces = collector.spans.filter((span) => span.name === 'foliwake.origin.live').map((span) => span.traceId);
  assert.equal(originTraces.length, answers.length, `each origin request is a trace: ${collector.names().join(', ')}`);
  const ids = new Set([...collector.spans.map((span) => span.traceId), ...traced.map((operation) => operation.trace.id)]);
  for (const answer of answers) {
    const text = `${JSON.stringify(answer.headers)}\n${answer.body}`;
    for (const id of ids) assert.ok(!text.includes(id), `no trace ID in a public answer (${answer.status})`);
    assert.equal(answer.headers.traceparent, undefined);
    assert.doesNotMatch(text, /traces\.example\.test/, 'nor the trace address');
  }
});
