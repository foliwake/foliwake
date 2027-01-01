// What clients are told of operations whose lists were removed, through core and the command line, on a site whose
// storage is a folder: the answers are the same but for the lists, their counts and the time they went.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { cleanDatabase, removalTimes } from '../operations/real-cleaning.js';
import { reduceRows } from '../operations/reduced-rows.js';
import { coreErrorOf } from './helpers.js';
import { lessonFiles, pagesSite } from './pages-site.js';

const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));
const COUNT = 3;

/** The answers after `removeLists` took lists out of a site's database: of `least` publisher's rows or more. */
function answersAfter(removeLists, least) {
  let removedAt; // by the ID of the operation, core's and the publisher's
  let storage;
  let s;
  let requests;
  let first;
  let earlier;

  const finished = async (accepted) => s.ok(await s.wait(accepted), accepted.kind);
  const get = (id) => s.core.operations.get({ site: s.site, id });
  const list = async () => (await s.core.operations.list({ site: s.site, limit: 50 })).operations;
  const status = () => s.core.sites.status({ site: s.site });
  const changes = (preview) => s.core.channels.changes({ site: s.site, preview, detail: true });

  /** The live code for a branch, without its commit: the engine looks up which one it was prepared from. */
  async function selectLiveCode(branch) {
    const code = (await status()).live.code_release;
    return s.core.branches.update({ site: s.site, branch, from: { code }, expect: { selection: null } });
  }

  /** A push, a scoped sync, a preview of every page and a publication of a folder, each with a retry key. */
  async function makeHistory() {
    const { site, core } = s;
    const selected = async () => (await core.sources.list({ site })).sources[0].selected.snapshot;
    const files = lessonFiles(COUNT, { 1: 1 });
    const push = {
      site,
      source: 'content',
      files,
      expect: { selected: await selected() },
      idempotencyKey: 'push-0001',
    };
    const pushed = await finished(await core.sources.push(push));
    const scope = { pages: ['p002'] };
    const sync = { site, target: { all: true }, scope, idempotencyKey: 'sync-0001' };
    const synced = await finished(await core.sources.sync(sync));
    const previewed = await finished(await core.channels.preview({ site, pages: null, expect: { preview: null } }));
    const expect = { preview: previewed.result.siteRelease };
    const publish = { site, select: { folders: ['/lessons'] }, expect, idempotencyKey: 'publish-0001' };
    const published = await finished(await core.channels.publish(publish));
    const branched = await finished(await selectLiveCode('before'));
    await s.push({ 0: 3, 1: 1 }); // the preview is ahead of live again
    await finished(await core.channels.preview({ site, pages: null, expect }));
    return { requests: { push, sync, publish }, first: { pushed, synced, previewed, published, branched } };
  }

  before(async () => {
    storage = await mkdtemp(path.join(os.tmpdir(), 'foliwake-details-'));
    s = await pagesSite({ count: COUNT, store: { endpoint: `file://${storage}` } });
    ({ requests, first } = await makeHistory());
    const preview = await s.preview();
    earlier = { list: await list(), status: await status(), preview, changes: await changes(preview) };
    const reduced = await removeLists(s);
    removedAt = removalTimes(s.dbPath);
    assert.ok(reduced.operations >= least && reduced.core_operations >= 3, JSON.stringify(reduced));
  });
  after(async () => {
    await s?.close();
    if (storage) await rm(storage, { recursive: true, force: true });
  });

  const SCOPE_LISTS = ['requested', 'read', 'readRequested', 'readNotRequested'].concat([
    'retained',
    'removed',
    'confirmed',
    'affected',
  ]);

  /** What is told of a sync now, made from what was told before. */
  function withoutLists(operation) {
    const results = operation.result.results.map(({ scope, items, ...facts }) => {
      if (!scope) return { ...facts, items: [], removedCounts: { items: items.length } };
      const had = SCOPE_LISTS.filter((name) => scope[name]?.length > 0);
      const counts = Object.fromEntries(had.map((name) => [name, scope[name].length]));
      const emptied = Object.fromEntries(had.map((name) => [name, []]));
      return {
        ...facts,
        items: [],
        scope: { ...scope, ...emptied },
        removedCounts: { items: items.length, scope: counts },
      };
    });
    return { ...operation, result: { results }, detailsRemovedAt: removedAt.get(operation.id) };
  }
  const expectedNow = (operation) => (removedAt.has(operation.id) ? withoutLists(operation) : operation);
  const statusRowNow = (row) => {
    const at = removedAt.get(row.operation_id);
    return at === undefined ? row : { ...row, details_removed_at: at };
  };

  test('get, wait and list: outcome, selection, diagnostics and counts of a sync stay', async () => {
    assert.deepEqual(await list(), earlier.list.map(expectedNow));
    for (const operation of Object.values(first)) {
      assert.deepEqual(await get(operation.id), expectedNow(operation));
      assert.deepEqual(await s.wait(operation), expectedNow(operation));
    }
    const { items, scope } = (await get(first.synced.id)).result.results[0].removedCounts;
    assert.equal(items, COUNT);
    assert.ok(scope.requested === 1 && scope.read > 0, JSON.stringify(scope));
  });

  test('a retry answers the first operation, and says that its lists are gone', async () => {
    assert.deepEqual(await s.core.sources.push(requests.push), expectedNow(first.pushed));
    assert.deepEqual(await s.core.sources.sync(requests.sync), expectedNow(first.synced));
    const { selected, ...published } = await s.core.channels.publish(requests.publish);
    assert.deepEqual(published, first.published);
    assert.equal(selected.length, COUNT);
    assert.equal((await list()).length, earlier.list.length, 'nothing new was started');
  });

  test('the same key for another request is refused, and starts nothing', async () => {
    const { push, sync, publish } = requests;
    const others = [
      () => s.core.sources.push({ ...push, files: lessonFiles(COUNT, { 2: 5 }) }),
      () => s.core.sources.sync({ ...sync, scope: { pages: ['p001'] } }),
      () => s.core.channels.publish({ ...publish, select: { folders: ['/other'] } }),
    ];
    for (const other of others) {
      assert.equal((await coreErrorOf(other())).coreError.code, 'IDEMPOTENCY_CONFLICT');
    }
    assert.equal((await list()).length, earlier.list.length);
  });

  test('site status: the publisher’s rows say when, and nothing else changed', async () => {
    const { operations, ...rest } = await status();
    const { operations: rows, ...before } = earlier.status;
    assert.deepEqual(rest, before);
    assert.deepEqual(operations, rows.map(statusRowNow));
  });

  test('the difference between preview and live is told as before', async () => {
    assert.equal(earlier.changes.pages.length, 1);
    assert.deepEqual(await changes(earlier.preview), earlier.changes);
  });

  test('the commit that code was prepared from is known, for a branch that selects the code', async () => {
    const { codeRelease, sourceRevision, state } = (await finished(await selectLiveCode('after'))).result;
    const before = first.branched.result;
    assert.match(sourceRevision, /^git:[0-9a-f]{40}$/);
    assert.deepEqual([codeRelease, sourceRevision, state], [before.codeRelease, before.sourceRevision, 'done']);
  });

  function run(...args) {
    const env = { ...process.env, NODE_NO_WARNINGS: '1', NO_COLOR: '1' };
    const command = [CLI, ...args, '--config', s.configFile];
    const {
      status: code,
      stdout,
      stderr,
    } = spawnSync(process.execPath, command, { env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(code, 0, stdout + stderr);
    return stdout;
  }

  test('the command line of today: --json has the additions; the text has the kept counts', () => {
    const { synced } = first;
    assert.deepEqual(JSON.parse(run('operation', 'get', synced.id, '--site', s.site, '--json')), expectedNow(synced));
    assert.match(run('operation', 'get', synced.id, '--site', s.site), new RegExp(`${synced.id}.*sync.*succeeded`));
    const again = run('source', 'sync', '--input', JSON.stringify(requests.sync));
    // The lists are gone: the number comes from `removedCounts`, and the text says since when.
    assert.match(again, new RegExp(`Source content: .*\\(${COUNT} page\\(s\\)\\)`));
    assert.match(
      again,
      /The lists of this sync were removed from the server on \d{4}-\d\d-\d\dT[\d:.]+Z; its counts stay\./,
    );
    const rows = JSON.parse(run('site', 'status', '--site', s.site, '--json')).operations;
    assert.ok(rows.some((row) => row.details_removed_at !== undefined));
    assert.ok(rows.every((row) => row.details_removed_at === removedAt.get(row.operation_id)));
  });

  test('work goes on: a new sync, a preview over the reduced one, and its publication', async () => {
    await s.push({ 1: 2 });
    const expect = { preview: await s.preview() };
    const made = await finished(await s.core.channels.preview({ site: s.site, pages: ['p001'], expect }));
    const publish = { site: s.site, pages: ['p001'], expect: { preview: made.result.siteRelease } };
    assert.equal((await finished(await s.core.channels.publish(publish))).state, 'succeeded');
    assert.equal('detailsRemovedAt' in (await get(made.id)), false);
  });

  test('a retry of a scoped sync is answered also when its page is gone; a new request is refused', async () => {
    const whole = { ...requests.sync, idempotencyKey: 'sync-0002' };
    const answered = await finished(await s.core.sources.sync(whole));
    const { selected } = (await s.core.sources.list({ site: s.site })).sources[0];
    const files = lessonFiles(COUNT).filter(({ path: file }) => !file.includes('p002'));
    const push = { site: s.site, source: 'content', files, expect: { selected: selected.snapshot } };
    await finished(await s.core.sources.push(push));
    assert.deepEqual(await s.core.sources.sync(whole), answered);
    assert.deepEqual(await s.core.sources.sync(requests.sync), expectedNow(first.synced));
    const refusals = {
      SYNC_SCOPE_UNKNOWN_PAGE: { ...whole, idempotencyKey: 'sync-0003' },
      IDEMPOTENCY_CONFLICT: { ...whole, scope: { pages: ['p001'] } },
    };
    for (const [code, request] of Object.entries(refusals)) {
      assert.equal((await coreErrorOf(s.core.sources.sync(request))).coreError.code, code);
    }
    const { idempotencyKey: _key, ...withoutKey } = whole;
    assert.equal((await coreErrorOf(s.core.sources.sync(withoutKey))).coreError.code, 'SYNC_SCOPE_UNKNOWN_PAGE');
  });
}

const TIMES = { timeout: 240_000 };
describe('operations whose lists were removed, every one', TIMES, () =>
  answersAfter(({ dbPath }) => reduceRows(dbPath), 3),
);
describe('operations after a cleaning by the engine', TIMES, () =>
  answersAfter(({ dbPath, site }) => cleanDatabase(dbPath, site), 1),
);
