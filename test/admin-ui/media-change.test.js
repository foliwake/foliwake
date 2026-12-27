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
/** The changes a person makes; `stores`: it brings bytes first. */
const CHANGES = {
  upload: { procedure: 'create', payload: { path: 'ge/a', file, title: 'A' }, stores: true },
  replace: { procedure: 'addVersion', payload: { ...on, file }, stores: true },
  restore: { procedure: 'addVersion', payload: { ...on, file }, stores: false },
  edit: { procedure: 'edit', payload: { ...on, alt: { en: 'A', ka: 'B' }, tags: ['x'] }, stores: false },
  move: { procedure: 'move', payload: { ...on, to: 'ge/b' }, stores: false },
  trash: { procedure: 'trash', payload: on, stores: false },
  untrash: { procedure: 'restore', payload: on, stores: false },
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
  ['a site bound to other storage', failure(409, 'SITE_BINDING_CONFLICT')],
  ['a site that is not there', failure(404, 'SITE_UNKNOWN')],
  ['a page that shows the picture since', failure(409, 'MEDIA_ITEM_IN_USE')],
  ['a refusal this dashboard does not know', failure(422, 'SOMETHING_NEW')],
];

/** Refusals of a request the catalog looked up and does not have. */
const DECISIVE = [
  failure(404, 'CATALOG_UNKNOWN_ITEM'),
  failure(409, 'CATALOG_ITEM_CHANGED'),
  failure(409, 'CATALOG_ITEM_EXISTS'),
  failure(409, 'CATALOG_NAME_TAKEN'),
  failure(409, 'CATALOG_NAME_IS_ALIAS'),
  failure(409, 'CATALOG_SAME_PATH'),
  failure(409, 'CATALOG_KIND_DIFFERS'),
  failure(409, 'CATALOG_ITEM_TRASHED'),
  failure(409, 'CATALOG_SAME_STATE'),
  failure(409, 'MEDIA_NAME_TRASHED'),
  failure(422, 'CATALOG_JOURNAL_FULL'),
  failure(409, 'MEDIA_DUPLICATE'),
];

/** What the first send answers, what the catalog says of the request then, and the outcome. */
const LOOKED_UP = [
  ['a lost answer of a change that was void', LOST, 'void', 'refused'],
  ['a lost answer of a change that waits', LOST, 'pending', 'unknown'],
  ['a lost answer nobody knows of', LOST, 'unknown', 'unknown'],
  ['a busy catalog that saved it', failure(429, 'CATALOG_BUSY'), 'applied', 'saved'],
  ['storage out of reach', failure(503, 'STORE_UNAVAILABLE'), 'unknown', 'unknown'],
  ['a damaged catalog that saved it', failure(500, 'CATALOG_INTEGRITY'), 'applied', 'saved'],
  ['a damaged catalog that cannot tell', failure(500, 'CATALOG_INTEGRITY'), LOST, 'unknown'],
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
    for (const error of DECISIVE) {
      const server = serverOf([{ throws: LOST }, { throws: error }]);
      const { run, change: sent } = runOf(change, server);
      assert.equal((await run.run()).kind, 'unknown');
      const { kind, retry } = await run.run();
      assert.deepEqual([kind, retry], ['refused', false], error.code);
      requireSame(server, sent, 2);
    }
  });

  test(`${name}: after a first answer that settles nothing the catalog is asked`, async () => {
    for (const [what, throws, asked, kind] of LOOKED_UP) {
      const { run } = runOf(change, serverOf([{ throws }], { ask: [asked] }));
      assert.equal((await run.run()).kind, kind, what);
    }
  });

  test(`${name}: a first refusal is not looked up`, async () => {
    const server = serverOf([{ throws: failure(409, 'CATALOG_NAME_TAKEN') }]);
    server.calls.ask = () => assert.fail('asked about a change that was refused');
    assert.equal((await runOf(change, server).run.run()).kind, 'refused');
  });

  test(`${name}: an id too old to be sent again settles nothing: an earlier try may still be saved`, async () => {
    const expired = failure(400, 'CATALOG_REQUEST_EXPIRED');
    const outcomeAfter = async (asked) => {
      const server = serverOf([{ throws: LOST }, { throws: expired }], { ask: [LOST, asked] });
      const { run } = runOf(change, server);
      await run.run();
      return (await run.run()).kind;
    };
    assert.deepEqual(await Promise.all(['applied', 'unknown', 'pending'].map(outcomeAfter)), [
      'saved',
      'unknown',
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

  test(`${name}: bytes are sent again only when the catalog says that it has neither them nor the change`, async () => {
    const gone = failure(404, 'MEDIA_FILE_NOT_STORED');
    const server = serverOf([{ throws: LOST }, { throws: gone }, {}], { ask: ['unknown'], store: [undefined, LOST] });
    const { run, change } = runOf(CHANGES[name], server);
    const steps = [];
    for (let step = 1; step <= 4; step += 1) {
      const { kind, retry } = await run.run();
      steps.push([kind, retry, server.stored.length, server.arrived.length]);
    }
    assert.deepEqual(steps, [
      ['unknown', undefined, 1, 1],
      ['refused', true, 1, 2],
      ['refused', true, 2, 2], // the bytes failed, and nothing was sent
      ['saved', undefined, 3, 3],
    ]);
    requireSame(server, change, 3);
  });
}

test('trash: a page shows the picture at the second try, and the first one is saved late', async () => {
  const inUse = failure(409, 'MEDIA_ITEM_IN_USE');
  const server = serverOf([{ throws: LOST }, { throws: inUse }, { throws: inUse }], {
    ask: ['unknown', 'unknown', 'applied'],
  });
  const { run, change } = runOf(CHANGES.trash, server);
  assert.equal((await run.run()).kind, 'unknown');
  assert.equal((await run.run()).kind, 'unknown', 'the refusal says nothing of the first try');
  assert.equal((await run.run()).kind, 'saved');
  requireSame(server, change, 3);
  const first = runOf(CHANGES.trash, serverOf([{ throws: inUse }]));
  assert.equal((await first.run.run()).kind, 'refused', 'a first try that is refused is refused');
});

test('the answer of a request sent before is of then: the picture is read as it is now', async () => {
  const server = serverOf([{ applies: true, throws: LOST }, {}], { ask: [LOST] });
  const read = [];
  server.calls.read = async (name) => (read.push(name), { id: 'as_1', state: 'active' });
  const { run } = runOf(CHANGES.trash, server);
  await run.run();
  assert.deepEqual((await run.run()).item, { id: 'as_1', state: 'active' });
  assert.deepEqual(read, ['~as_1']);
  server.calls.read = () => assert.fail('a first answer is of now');
  assert.equal((await runOf(CHANGES.trash, serverOf([{}])).run.run()).item.id, 'as_1');
});
