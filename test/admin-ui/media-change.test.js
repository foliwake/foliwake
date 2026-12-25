// One change of the catalog with an outcome nobody knows (admin-ui/src/screens/media/change-run.ts): the same rules for
// an upload, a replacement, a restored version, an edit and a move. The server here records every request that reaches
// it and, like the journal, applies a request id once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { ApiError } = await importSource('api/api-error.ts');
const { ChangeRun } = await importSource('screens/media/change-run.ts');

const file = { sha256: 'a'.repeat(64), bytes: 3, ext: 'png' };
const on = { item: '~as_1', rev: 3 };
/** The five changes a person makes; `stores`: it brings bytes first. */
const CHANGES = {
  upload: { procedure: 'create', payload: { path: 'ge/a', file, title: 'A' }, stores: true },
  replace: { procedure: 'addVersion', payload: { ...on, file }, stores: true },
  restore: { procedure: 'addVersion', payload: { ...on, file }, stores: false },
  edit: { procedure: 'edit', payload: { ...on, alt: { en: 'A', ka: 'B' }, tags: ['x'] }, stores: false },
  move: { procedure: 'move', payload: { ...on, to: 'ge/b' }, stores: false },
};

const failure = (status, code) => new ApiError(status, { code, message: code });
const LOST = failure(0, 'NETWORK');

/** A server: `answers` says for each arriving change whether it is applied, and what the browser gets of it. */
function serverOf(answers, { ask = [], store = [] } = {}) {
  const arrived = [];
  const applied = new Set();
  const stored = [];
  return {
    arrived,
    applied,
    stored,
    calls: {
      send: async (procedure, input) => {
        arrived.push([procedure, structuredClone(input)]);
        const { applies = false, throws = null } = answers.shift() ?? { applies: true };
        if (applies) applied.add(input.request);
        if (throws) throw throws;
        return { request: input.request, outcome: 'changed', item: { id: 'as_1' } };
      },
      ask: async (request) => {
        const answer = ask.shift();
        if (answer instanceof Error) throw answer;
        return { request, state: answer ?? (applied.has(request) ? 'applied' : 'unknown'), reason: null };
      },
      read: async () => ({ id: 'as_1' }),
      store: async (signal) => {
        const step = store.shift();
        stored.push(signal);
        if (step instanceof Error) throw step;
        await step?.(signal);
      },
    },
  };
}

let made = 0;
function runOf({ procedure, payload, stores }, server) {
  const { store, ...calls } = server.calls;
  const change = { site: 'a', request: `rq_${++made}`, procedure, payload: structuredClone(payload) };
  const run = new ChangeRun(change, { ...calls, ...(stores ? { store } : {}) });
  return { run, change };
}

/** Every request that arrived is the first one: its id and its whole payload. */
function requireSame(server, { request, procedure, payload }, times) {
  const first = [procedure, { ...payload, site: 'a', request }];
  assert.deepEqual(server.arrived, Array(times).fill(first));
}

/** Failures that say nothing about a request that was sent before. */
const BETWEEN = [
  ['the network', LOST],
  ['a busy site', failure(429, 'STATE_LOCKED')],
  ['a busy catalog', failure(429, 'CATALOG_BUSY')],
  ['a limit', failure(429, 'RATE_LIMITED')],
  ['an ended session', failure(401, 'UNAUTHENTICATED')],
  ['a lost right', failure(403, 'ROLE_FORBIDS')],
  ['moved storage', failure(503, 'STORAGE_MOVED')],
  ['a stopped catalog', failure(500, 'CATALOG_INTEGRITY')],
];

for (const [name, change] of Object.entries(CHANGES)) {
  for (const [what, error] of BETWEEN) {
    test(`${name}: unknown stays unknown over ${what}, and the same request ends it`, async () => {
      const server = serverOf([{ applies: true, throws: LOST }, { throws: error }, {}], { ask: [LOST, LOST] });
      const { run, change: sent } = runOf(change, server);
      assert.equal((await run.run()).kind, 'unknown');
      assert.equal((await run.run()).kind, 'unknown');
      assert.equal((await run.run()).kind, 'saved');
      requireSame(server, sent, 3);
      assert.equal(server.applied.size, 1);
      assert.equal(server.stored.length, change.stores ? 1 : 0, 'the bytes were there before the change was sent');
    });
  }

  test(`${name}: a lost answer of a saved change is looked up, and nothing is sent twice`, async () => {
    const server = serverOf([{ applies: true, throws: LOST }]);
    const { run, change: sent } = runOf(change, server);
    assert.equal((await run.run()).kind, 'saved');
    requireSame(server, sent, 1);
  });

  test(`${name}: what the catalog decides ends the doubt`, async () => {
    const server = serverOf([{ throws: LOST }, { throws: failure(409, 'CATALOG_ITEM_CHANGED') }]);
    const { run, change: sent } = runOf(change, server);
    assert.equal((await run.run()).kind, 'unknown');
    const { kind, retry } = await run.run();
    assert.deepEqual([kind, retry], ['refused', false]);
    requireSame(server, sent, 2);
  });

  test(`${name}: an id too old to be applied is refused only when the catalog has no record of it`, async () => {
    const expired = failure(400, 'CATALOG_REQUEST_EXPIRED');
    const outcomeAfter = async (asked) => {
      const server = serverOf([{ throws: LOST }, { throws: expired }], { ask: [LOST, asked] });
      const { run } = runOf(change, server);
      await run.run();
      return (await run.run()).kind;
    };
    assert.deepEqual(await Promise.all(['applied', 'unknown', 'pending'].map(outcomeAfter)), [
      'saved',
      'refused',
      'unknown',
    ]);
  });

  test(`${name}: a first refusal is known, and says whether it passes`, async () => {
    const rows = [
      [failure(429, 'STATE_LOCKED'), true],
      [failure(503, 'STORAGE_MOVED'), true],
      [failure(409, 'CATALOG_NAME_TAKEN'), false],
      [failure(403, 'ROLE_FORBIDS'), false],
    ];
    for (const [error, retry] of rows) {
      const { run } = runOf(change, serverOf([{ throws: error }]));
      const state = await run.run();
      assert.deepEqual([state.kind, state.retry], ['refused', retry], error.code);
    }
  });

  test(`${name}: once sent it can no longer be stopped`, async () => {
    const server = serverOf([]);
    const { send } = server.calls;
    let run;
    let wasStopped = null;
    server.calls.send = (...sent) => {
      wasStopped = run.stop();
      return send(...sent);
    };
    ({ run } = runOf(change, server));
    assert.equal((await run.run()).kind, 'saved');
    assert.equal(wasStopped, false);
  });

  test(`${name}: what is typed after it was made changes nothing of it`, async () => {
    const server = serverOf([{ throws: LOST }, {}]);
    const payload = structuredClone(change.payload);
    const { store, ...calls } = server.calls;
    const run = new ChangeRun({ site: 'a', request: 'rq_x', procedure: change.procedure, payload }, calls);
    await run.run();
    for (const key of Object.keys(payload)) payload[key] = 'typed anew';
    await run.run();
    requireSame(server, { request: 'rq_x', ...change }, 2);
  });
}

for (const name of ['upload', 'replace']) {
  test(`${name}: stopped while its bytes are on their way, the change is never sent`, async () => {
    let run;
    const server = serverOf([], { store: [async () => assert.equal(run.stop(), true)] });
    ({ run } = runOf(CHANGES[name], server));
    assert.equal((await run.run()).kind, 'stopped');
    assert.equal(server.stored[0].aborted, true, 'the upload itself is ended');
    assert.equal((await run.run()).kind, 'stopped');
    assert.deepEqual(server.arrived, []);
  });

  test(`${name}: bytes that do not arrive leave nothing open, and are sent again`, async () => {
    const server = serverOf([], { store: [LOST] });
    const { run, change } = runOf(CHANGES[name], server);
    const state = await run.run();
    assert.deepEqual([state.kind, state.retry], ['refused', true]);
    assert.equal((await run.run()).kind, 'saved');
    requireSame(server, change, 1);
  });

  test(`${name}: bytes that fail on a later try do not make an unknown change a failed one`, async () => {
    const gone = failure(404, 'MEDIA_FILE_NOT_STORED');
    const answers = [{ throws: LOST }, { throws: gone }, { throws: LOST }, {}];
    const server = serverOf(answers, { ask: ['unknown', 'unknown'], store: [undefined, undefined, LOST] });
    const { run, change } = runOf(CHANGES[name], server);
    assert.equal((await run.run()).kind, 'unknown');
    assert.deepEqual([(await run.run()).kind, run.state.retry], ['refused', true], 'the storage lost the bytes');
    assert.equal((await run.run()).kind, 'unknown', 'stored and sent again, and its answer lost');
    assert.equal(run.stop(), false);
    assert.equal((await run.run()).kind, 'saved');
    requireSame(server, change, 4);
  });
}
