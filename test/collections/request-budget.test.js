// Requests made for the code waiting in preview (structured-content.md §5.5): an operation given the waiting budget
// spends it with every approved HTTP request it makes (op.fetch, retries and redirects included), never the job's.
// So a waiting read that uses approved HTTP cannot take the request a required live operation still needs.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { HostLedger } from '../../dist/sources/acquisition/ledger.js';
import { fetchLedger, operate } from '../../dist/sources/sync-job.js';
import { removeDir, tempDir } from '../sources/helpers.js';

const T = { timeout: 30_000 };
let server;
let base;
let hits = 0;
let dir;

before(async () => {
  dir = await tempDir('request-budget');
  server = http.createServer((req, res) => {
    hits += 1;
    if (req.url === '/redirect') return res.writeHead(302, { location: '/table.csv' }).end();
    res.writeHead(200, { 'content-type': 'text/csv' }).end('id\na\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await removeDir(dir);
});

/** The parts of a job context that operate() reads, with `maxRequests` operations and requests per budget. */
function jobOf(maxRequests) {
  const silent = { info() {}, warn() {}, error() {}, debug() {} };
  return {
    source: { id: 'data', plugin: 'fake' },
    plugin: { descriptor: { id: 'fake' } },
    limits: { maxRequests, maxDownloadBytes: 1_000_000, maxMediaBytes: 1_000_000, maxPageBytes: 1_000_000 },
    controller: new AbortController(),
    external: null,
    deadline: Date.now() + 20_000,
    scratchRoot: dir,
    budget: { requests: 0, downloaded: 0, maxDownloadBytes: 1_000_000 },
    redact: (text) => text,
    secrets: { values: [] },
    logger: silent,
    policy: { allowHosts: ['127.0.0.1'] },
    root: dir,
    scanDir: path.join(dir, 'scan'),
    workDir: dir,
    stop: null,
    pending: new Set(),
    session: null,
    options: { minFreeBytes: 0 },
    maxSnapshotBytes: 1_000_000,
    rate: fetchLedger({ hostLedger: new HostLedger({ dir: null }) }, {}),
    retryAfterMs: null,
    stateDir: null,
    repositoryRequest: null,
    acquisition: null,
  };
}

const ok = (value) => ({ ok: true, value });

test('a waiting read that fetches over approved HTTP leaves the live budget whole', T, async () => {
  // Five per budget: the waiting read spends four (itself and three requests), the live operation two. On one shared
  // budget the live operation would be the sixth and seventh request, and fail.
  const job = jobOf(5);
  // The waiting read: three approved requests, one of them a redirect (two requests).
  const waiting = await operate(
    job,
    'readTableFile',
    async (op) => {
      for (const url of [`${base}/table.csv`, `${base}/redirect`]) await (await op.fetch(url)).arrayBuffer();
      return 'read';
    },
    ok,
    'waiting',
  );
  assert.equal(waiting, 'read');
  assert.equal(job.budget.requests, 0, 'the job spent nothing');
  assert.equal(job.waitingBudget.requests, 4, 'the read and its three requests, the redirect included');
  assert.equal(job.budget.downloaded, 0, 'nor any byte of the job');
  // The required live operation, and its own fetch, on the job's budget.
  const live = await operate(job, 'readPage', async (op) => (await op.fetch(`${base}/table.csv`)).text(), ok);
  assert.equal(live, 'id\na\n');
  assert.equal(job.budget.requests, 2);
  assert.ok(hits >= 4);
});

test('the waiting budget runs out on its own: the job budget stays', T, async () => {
  const job = jobOf(2);
  const fetchTwice = async (op) => {
    await (await op.fetch(`${base}/table.csv`)).text();
    await (await op.fetch(`${base}/table.csv`)).text();
  };
  await assert.rejects(operate(job, 'readTableFile', fetchTwice, ok, 'waiting'));
  assert.equal(job.budget.requests, 0);
  await operate(job, 'readPage', async () => 'live', ok);
  assert.equal(job.budget.requests, 1);
});
