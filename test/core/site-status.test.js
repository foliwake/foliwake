// sites.status: what its answer may hold.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createOperatorCaller } from '../../dist/core/index.js';
import { createPublisher } from '../../dist/publish/index.js';
import { BUCKET, SECRET, fakeRuntime } from './helpers.js';

const SITE_RELEASE = `sr_${'a'.repeat(32)}`;
const CODE_RELEASE = `cd_${'b'.repeat(64)}`;

// A status whose every free-text field holds something core must not repeat.
const hostileStatus = () => ({
  live: { generation: 3, site_release: 'sr_1', content_release: 'cr_1', code_release: 'cd_1', operation: 'op_1', committed_at: '2026-11-07T10:00:00.000Z', source_revision: 'abc', source_repository: { mode: 'local', identity: 'local:/srv/old-checkout' } },
  preview: null,
  operations: [
    {
      operation_id: 'op_1',
      kind: 'publish',
      state: 'failed',
      pages: ['help', '/srv/private/page'],
      created_at: '2026-11-07T10:00:00.000Z',
      message: `Bucket ${BUCKET} refused /srv/foliwake/state/acme/publisher.sqlite with key ${SECRET}`,
      site_release: null,
      generation: null,
      rollback_to: '/srv/private/rollback-target',
      code_release: '/srv/private/code-target',
      source_revision: null,
      source_repository: { mode: 'remote', identity: 'https://user:token@example.com/acme.git' },
      block_warnings: [{ code: 'BLOCKS_DEFINITION_CHANGED', block: `block in ${BUCKET}`, code_release: 'cd_1', old_signature: 'a', new_signature: null, page_count: 1, pages: ['/srv/private/page'], message: 'see failed:/srv/private/key and path /custom-root/private/file' }],
    },
  ],
  pendingInvalidations: 1,
  pendingByCache: [{ target: 'varnish http://user:pass@127.0.0.1:8090', pending: 1, attempts: 2, lastError: `cannot read /tmp/foliwake/${BUCKET}/token` }],
  cache: { configured: true, target: 'varnish http://user:pass@127.0.0.1:8090' },
});

// A plugin reports any text as a revision.
const hostilePreviewVersion = async () => ({
  site_release: 'sr_2',
  generation: 1,
  committed_at: 't',
  pages: ['/srv/private/page'],
  inputs: { docs: { snapshot: 'sn_1', sequence: 4, revision: `/srv/private/rev ${BUCKET} ${SECRET} https://user:token@example.com/r`, selected_at: 't' } },
  code_release: 'cd_1',
  live_code_release: 'cd_1',
});

const statusOf = (options) => createOperatorCaller(fakeRuntime(options).runtime).sites.status({ site: 'acme' });
const stringsIn = (value) => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : []);

test('JSON-serialisable, with no absolute path, bucket name or secret, nested text included', async () => {
  const answer = await statusOf({ status: hostileStatus, previewVersion: hostilePreviewVersion });
  assert.deepEqual(JSON.parse(JSON.stringify(answer)), answer);
  assert.ok(answer.operations[0].block_warnings.length === 1 && answer.previewVersion.inputs.docs, 'the nested fields are there');
  for (const text of stringsIn(answer)) {
    assert.doesNotMatch(text, new RegExp(`${BUCKET}|${SECRET}|token@|user:pass`), text);
    assert.doesNotMatch(text, /\/(Users|srv|tmp|custom-root)\b/, text);
  }
});

test('the facts stay', async () => {
  const answer = await statusOf({ status: hostileStatus, previewVersion: hostilePreviewVersion });
  assert.equal(answer.site, 'acme');
  assert.equal(answer.live.site_release, 'sr_1');
  assert.equal(answer.operations[0].state, 'failed');
  assert.equal(answer.pendingByCache[0].attempts, 2);
  assert.equal(answer.previewVersion.site_release, 'sr_2');
});

test('a local repository identity is not repeated at all', async () => {
  const answer = await statusOf({ status: hostileStatus });
  assert.deepEqual(answer.live.source_repository, { mode: 'local', identity: 'local' });
});

test('page fields: a valid page ID passes, anything else is <invalid>, in all three places', async () => {
  const pages = ['help', 'a-page-2', '/srv/private/key', '/docs/a', 'Bad Id', ''];
  const expected = ['help', 'a-page-2', '<invalid>', '<invalid>', '<invalid>', '<invalid>'];
  const status = () => {
    const engine = hostileStatus();
    engine.operations[0].pages = pages;
    engine.operations[0].block_warnings[0].pages = pages;
    return engine;
  };
  const answer = await statusOf({ status, previewVersion: async () => ({ ...(await hostilePreviewVersion()), pages }) });
  assert.deepEqual(answer.operations[0].pages, expected);
  assert.deepEqual(answer.operations[0].block_warnings[0].pages, expected);
  assert.deepEqual(answer.previewVersion.pages, expected);
});

test('rollback_to and an operation code_release: stored before validation, so only the release ID form passes', async () => {
  for (const [rollbackTo, codeRelease, expectedRollback, expectedCode] of [
    [SITE_RELEASE, CODE_RELEASE, SITE_RELEASE, CODE_RELEASE],
    [CODE_RELEASE, CODE_RELEASE, CODE_RELEASE, CODE_RELEASE],
    [null, null, null, null],
    ['/srv/private/key', '/srv/private/key', '<invalid>', '<invalid>'],
    [`${SITE_RELEASE}x`, SITE_RELEASE, '<invalid>', '<invalid>'],
  ]) {
    const status = () => {
      const engine = hostileStatus();
      engine.operations[0].rollback_to = rollbackTo;
      engine.operations[0].code_release = codeRelease;
      return engine;
    };
    const answer = await statusOf({ status });
    assert.equal(answer.operations[0].rollback_to, expectedRollback);
    assert.equal(answer.operations[0].code_release, expectedCode);
  }
});

test('an older stored record without a revision still reads', async () => {
  const previewVersion = async () => ({ ...(await hostilePreviewVersion()), inputs: { docs: { snapshot: 'sn_1', sequence: 4, selected_at: 't' } } });
  assert.equal((await statusOf({ previewVersion })).previewVersion.inputs.docs.revision, null);
});

test('an open write of live that brings redirects says so; the others say nothing', async () => {
  const status = () => {
    const told = hostileStatus();
    const [operation] = told.operations;
    told.operations = [{ ...operation, state: 'commit_unknown', redirects: true }, operation];
    return told;
  };
  const { operations } = await statusOf({ status });
  assert.deepEqual(operations.map((operation) => operation.redirects), [true, undefined]);
});

test('a new engine field does not cross the boundary without a decision', async () => {
  const status = () => {
    const engine = hostileStatus();
    engine.newField = 'x';
    engine.live.newField = 'x';
    engine.operations[0].newField = 'x';
    engine.operations[0].block_warnings[0].newField = 'x';
    engine.pendingByCache[0].newField = 'x';
    engine.cache.newField = 'x';
    return engine;
  };
  const previewVersion = async () => {
    const version = await hostilePreviewVersion();
    version.newField = 'x';
    version.inputs.docs.newField = 'x';
    return version;
  };
  const answer = await statusOf({ status, previewVersion });
  assert.equal(JSON.stringify(answer).includes('newField'), false);
});

test('over a real publisher: reads only, and no table of core appears', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-core-'));
  try {
    const dbPath = path.join(dir, 'publisher.sqlite');
    const reads = [];
    // Status needs only `get`; any other store call throws here.
    const store = { get: async (key) => (reads.push(key), { status: 'missing' }) };
    const publisher = await createPublisher({ store, dbPath, cwd: dir, site: 'acme', purger: null });
    const tablesBefore = tablesOf(dbPath);
    const runtime = { sites: async () => [{ id: 'acme', privateValues: { stateDir: dir, words: [] } }], openStatusReader: async () => publisher };
    const answer = await createOperatorCaller(runtime).sites.status({ site: 'acme' });
    assert.equal(answer.live, null);
    assert.ok(reads.length > 0);
    assert.deepEqual(tablesOf(dbPath), tablesBefore, 'a status read adds no table');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function tablesOf(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
  } finally {
    db.close();
  }
}

test('files: each kind limit, the ceilings and the Worker delivery ceiling; null without the setting', async () => {
  const { resolveDataSettings } = await import('../../dist/sites/file-settings.js');
  const MB = 1024 * 1024;
  const withData = (data) => {
    const { runtime } = fakeRuntime({ status: hostileStatus, previewVersion: hostilePreviewVersion });
    runtime.siteSettings = async () => ({ codeRelease: 'auto', stateDir: '/nonexistent/state', ...data });
    return createOperatorCaller(runtime).sites.status({ site: 'acme' });
  };
  assert.equal((await withData({})).files, null);
  const files = { files: { limits: { audio: { maxBytes: 150 * MB } } } };
  const answer = await withData({ data: resolveDataSettings(files) });
  assert.deepEqual(answer.files.limits.audio, {
    maxBytes: 150 * MB,
    siteMaxBytes: 150 * MB,
    defaultBytes: 20 * MB,
    ceilingBytes: 200 * MB,
    overWorkerCeiling: true,
  });
  assert.equal(answer.files.limits.geojson.overWorkerCeiling, false);
  assert.equal(answer.files.limits.image.maxBytes, 20 * MB);
  assert.equal(answer.files.maxReleaseBytes, 50 * MB);
  assert.equal(answer.files.releaseCeilingBytes, 1024 * MB);
  assert.equal(answer.files.workerMaxBytes, 100 * MB);
});

// Operation rows as the publisher stores them; `preview_mode` lives in the intent body only.
const INSERT_OPERATION = `INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at, message)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;

function insertOperations(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  try {
    const insert = db.prepare(INSERT_OPERATION);
    for (const { id, mode, at, state = 'done' } of rows) {
      const intent = { operation_id: id, kind: 'preview', pages: ['help'], ...(mode ? { preview_mode: mode } : {}) };
      insert.run(id, 'preview', state, JSON.stringify(intent), at, at, null);
    }
  } finally {
    db.close();
  }
}

const STATUS_ROWS = [
  { id: 'op_m1', mode: 'migration', at: '2026-12-01T10:00:00.000Z', state: 'failed' },
  { id: 'op_m2', mode: 'migration', at: '2026-12-02T10:00:00.000Z' },
  { id: 'op_m3', mode: 'migration', at: '2026-12-02T10:00:00.000Z' }, // the same time: the later row is newer
  { id: 'op_s1', mode: 'selected', at: '2026-12-03T10:00:00.000Z' },
  { id: 'op_p1', at: '2026-12-04T10:00:00.000Z' },
];

/**
 * A real publisher database holding `rows`, and core over it. Core closes its status reader after each
 * answer, so every call opens a publisher on the same database.
 */
async function withStatusSite(rows, run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-core-'));
  const dbPath = path.join(dir, 'publisher.sqlite');
  const store = { get: async () => ({ status: 'missing' }) };
  const open = () => createPublisher({ store, dbPath, cwd: dir, site: 'acme', purger: null });
  const publisher = await open();
  try {
    insertOperations(dbPath, rows);
    const site = { id: 'acme', privateValues: { stateDir: dir, words: [] } };
    const core = createOperatorCaller({ sites: async () => [site], openStatusReader: open });
    await run({ publisher, core });
  } finally {
    publisher.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const withoutOperations = (status) => ({ ...status, operations: null });

test('publisher status, last-migration: only the newest migration operation; the rest is the same', async () => {
  await withStatusSite(STATUS_ROWS, async ({ publisher }) => {
    const all = await publisher.status();
    assert.deepEqual(all.operations.map((row) => row.operation_id), ['op_m1', 'op_m2', 'op_m3', 'op_s1', 'op_p1']);
    const last = await publisher.status({ operations: 'last-migration' });
    assert.deepEqual(last.operations, all.operations.filter((row) => row.operation_id === 'op_m3'));
    assert.deepEqual(withoutOperations(last), withoutOperations(all));
  });
});

test('sites.status operations: none lists no operation; codeRollout and the rest are the same', async () => {
  await withStatusSite(STATUS_ROWS, async ({ core }) => {
    const full = await core.sites.status({ site: 'acme' });
    assert.equal(full.operations.length, 5, 'the default lists every operation');
    assert.deepEqual(await core.sites.status({ site: 'acme', operations: 'all' }), full);
    const lean = await core.sites.status({ site: 'acme', operations: 'none' });
    assert.deepEqual(lean.operations, []);
    assert.equal(lean.codeRollout.lastAttempt.operationId, 'op_m3');
    assert.deepEqual(withoutOperations(lean), withoutOperations(full));
  });
});

test('operations: none with no migration recorded: no last attempt; another value is refused', async () => {
  await withStatusSite(STATUS_ROWS.filter((row) => row.mode !== 'migration'), async ({ publisher, core }) => {
    assert.deepEqual((await publisher.status({ operations: 'last-migration' })).operations, []);
    assert.equal((await core.sites.status({ site: 'acme', operations: 'none' })).codeRollout.lastAttempt, null);
    const refused = core.sites.status({ site: 'acme', operations: 'some' });
    await assert.rejects(refused, (error) => error.coreError?.code === 'INVALID_INPUT');
  });
});
