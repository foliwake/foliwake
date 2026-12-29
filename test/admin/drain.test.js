// A stopping dashboard waits for all of its work (src/admin/operations.ts drain(),
// src/admin/server-stop.ts): every publication it accepted, the ones still queued behind another
// too, a request it was still answering when it stopped (with the job that request starts), and a
// core procedure over /api/rpc, whose handler returns before the procedure has answered.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { Operations } from '../../dist/admin/operations.js';
import { coreHandler } from '../../dist/http/rpc.js';
import { operator } from '../core/helpers.js';
import { RequestTracker, stopWork } from '../../dist/admin/server-stop.js';

const SITE = {
  id: 's',
  codeRoot: path.join(os.homedir(), 'sites', 'demo'),
  stateDir: path.join(os.homedir(), 'sites', 'demo', '.foliwake'),
  contentRoot: path.join(os.homedir(), 'sites', 'demo', 'content'),
  store: { bucket: 'demo-bucket', endpoint: 'http://127.0.0.1:9' },
  cache: {},
  sources: [],
};
const PUBLISHED = { result: { operationId: 'op', kind: 'content_publish', state: 'committed', generation: 2, siteRelease: `sr_${'b'.repeat(32)}` }, inputs: {}, warnings: [] };
const PUBLISH = { pages: ['p'], expect: { preview: `sr_${'a'.repeat(32)}` } };

/** Operations whose publications each wait until the test releases them: `gates[i]()` ends the i-th. */
function gatedOperations() {
  const gates = [];
  const contentOperation = () => new Promise((resolve) => gates.push(() => resolve(PUBLISHED)));
  return { gates, operations: new Operations({ env: {}, currentConfigDigest: async () => null, contentOperation }) };
}

async function until(check, what) {
  for (const deadline = Date.now() + 5000; !check(); ) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('drain() waits for every publication accepted, also one still queued behind another', async () => {
  const { gates, operations } = gatedOperations();
  const first = operations.startPublish(SITE, PUBLISH);
  const second = operations.startPublish(SITE, PUBLISH);
  await until(() => gates.length === 1, 'the first publication starts');
  let drained = false;
  const draining = operations.drain().then(() => {
    drained = true;
  });
  gates[0]();
  await until(() => first.state !== 'running', 'the first publication ends');
  await until(() => gates.length === 2, 'the queued publication starts');
  assert.equal(drained, false, 'the queued publication was still to run when the first ended');
  gates[1]();
  await draining;
  assert.deepEqual([first.state, second.state], ['succeeded', 'succeeded']);
});

test('stopWork(): a request still being answered when the server stops starts its job; the stop waits for that job', async () => {
  const { gates, operations } = gatedOperations();
  const requests = new RequestTracker();
  let enter;
  const entered = new Promise((resolve) => (enter = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  let job = null;
  // A request handler paused before it starts its job (as one that waits for its site or plugins).
  const server = createServer((_req, res) => {
    const work = (async () => {
      enter();
      await released;
      job = operations.startPublish(SITE, PUBLISH);
      res.end();
    })();
    requests.track(work, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const answered = new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/' }, (res) => resolve(`answered ${res.statusCode}`));
    req.on('error', (error) => resolve(`connection ended: ${error.code}`));
    req.end();
  });
  await entered;
  let stopped = false;
  const stopping = stopWork(server, requests, operations).then(() => {
    stopped = true;
  });
  release(); // the handler goes on after the stop began, and starts its job
  assert.equal(await answered, 'answered 200', 'the request in flight is answered, not cut off');
  await until(() => gates.length === 1, 'the job of the paused request starts');
  assert.equal(stopped, false, 'the stop waits for that job');
  gates[0]();
  await stopping;
  assert.equal(job.state, 'succeeded');
});

test('stopWork(): what a request may be waiting for is stopped before the request is waited for', async () => {
  const { operations } = gatedOperations();
  const requests = new RequestTracker();
  let entered = false;
  let cleaningEnds;
  const cleaning = new Promise((resolve) => (cleaningEnds = resolve));
  // A request that needs the checkout which is being cleaned: it is answered only when the cleaning has ended.
  const server = createServer((_req, res) => {
    entered = true;
    requests.track(
      cleaning.then(() => res.end()),
      res,
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const answer = fetch(`http://127.0.0.1:${server.address().port}/`);
  await until(() => entered, 'the request arrives');
  await stopWork(server, requests, operations, async () => cleaningEnds());
  assert.equal((await answer).status, 200);
});

test('stopWork(): a core mutation over /api/rpc in flight is answered before the stop goes on', async () => {
  const { operations } = gatedOperations();
  const requests = new RequestTracker();
  let enter;
  const entered = new Promise((resolve) => (enter = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  // The mutation pauses where it reads the site (as one that waits for its storage).
  const runtime = {
    logDetail: () => {},
    sites: async () => {
      enter();
      await released;
      return [{ id: 'acme', org: 'acme', privateValues: { words: [] } }];
    },
  };
  const rpc = coreHandler({ runtime, basePath: '/api/rpc/', grantOf: () => operator });
  const server = createServer((req, res) => requests.track(rpc(req, res), res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const answered = new Promise((resolve) => {
    const body = JSON.stringify({ site: 'acme', rev: 'a'.repeat(40) });
    const req = request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/rpc/code.deploy', headers: { 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(`answered ${res.statusCode}`));
    });
    req.on('error', (error) => resolve(`connection ended: ${error.code}`));
    req.end(body);
  });
  await entered;
  let stopped = false;
  const stopping = stopWork(server, requests, operations).then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(stopped, false, 'the stop waits for the mutation in flight');
  release();
  assert.match(await answered, /^answered \d{3}$/, 'the mutation answered on its connection');
  await stopping;
});

test('stopWork(): a core mutation whose client has gone still finishes before the stop goes on', async () => {
  const { operations } = gatedOperations();
  const requests = new RequestTracker();
  const events = [];
  let enter;
  const entered = new Promise((resolve) => (enter = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  // The mutation pauses where it reads the site; what it does next is recorded.
  const runtime = {
    logDetail: () => {},
    sites: async () => {
      enter();
      await released;
      return [{ id: 'acme', org: 'acme', privateValues: { words: [] } }];
    },
    siteSettings: async () => {
      events.push('the mutation went on');
      throw new Error('no site settings in this test');
    },
  };
  const rpc = coreHandler({ runtime, basePath: '/api/rpc/', grantOf: () => operator });
  const server = createServer((req, res) => requests.track(rpc(req, res), res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const req = request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/rpc/code.deploy', headers: { 'content-type': 'application/json' } });
  const gone = new Promise((resolve) => req.on('error', resolve));
  req.end(JSON.stringify({ site: 'acme', rev: 'a'.repeat(40) }));
  await entered;
  req.destroy(); // the client disconnects while the mutation is paused
  await gone;
  const stopping = stopWork(server, requests, operations).then(() => events.push('stopped'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(events, [], 'the stop waits for the mutation of the client that has gone');
  release();
  await stopping;
  assert.deepEqual(events, ['the mutation went on', 'stopped']);
});
