// Reverse read.
// Objects, refs and state written by the CURRENT engine (the golden sequence) are read by the readers
// of an OLDER built engine: its SiteHistory, its origin (live and preview) and its publisher status.
// This is what rolling back to the old binary needs from the data.
//
// Scope: old readers read new data. It does not exercise every recovery or deployment action of the
// old binary.
//
// Needs FOLIWAKE_OLD_ENGINE: a clean checkout of 9084a08 (or a later approved base) after `pnpm build`.
// Without it, this test is reported as SKIPPED, never as passed. `pnpm test:old-engine`, the step before a release, sets
// FOLIWAKE_OLD_ENGINE_REQUIRED=1: then it FAILS without an old engine. An actual run is a merge gate for the
// R3 PRs that touch written bytes or their code path (P1, P3, P7, P8); record that run in the PR.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { SiteHistory } from '../../dist/history/chain.js';
import { startOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { cleanDatabase } from '../operations/real-cleaning.js';
import { runGoldenSequence } from './golden-sequence.js';

const OLD = process.env.FOLIWAKE_OLD_ENGINE ? path.resolve(process.env.FOLIWAKE_OLD_ENGINE) : null;
const skip = !OLD
  ? 'FOLIWAKE_OLD_ENGINE is not set (a built checkout of the old engine); SKIPPED, not passed'
  : !existsSync(path.join(OLD, 'dist', 'publish', 'index.js'))
    ? `FOLIWAKE_OLD_ENGINE=${OLD} has no built dist/; SKIPPED, not passed`
    : false;
const PAGES = ['/', '/questions', '/help', '/lesson', '/missing'];

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, etag: res.headers.etag ?? null, type: res.headers['content-type'] ?? null, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

// A skipped run must show up in the counts as a skipped TEST (a skipped suite counts nothing).
if (skip && process.env.FOLIWAKE_OLD_ENGINE_REQUIRED === '1') {
  test('an older engine is there to read with', () => assert.fail(skip));
} else if (skip) test('R3 P0: an older engine reads what the current engine wrote', { skip }, () => {});
else describe('R3 P0: an older engine reads what the current engine wrote', () => {
  const old = (relative) => import(pathToFileURL(path.join(OLD, 'dist', relative)).href);
  let run;
  let oldStore;
  const servers = [];

  before(async () => {
    run = await runGoldenSequence();
    const { createMemoryStore } = await old('store/index.js');
    oldStore = createMemoryStore();
    for (const key of run.store.keys()) {
      const got = await run.store.get(key);
      const put = await oldStore.putCreateOnly(key, got.body, got.contentType);
      assert.equal(put.status, 'created', key);
    }
  });

  after(async () => {
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    await run?.cleanup();
  });

  const serve = async (start, store, channel) => {
    const server = await start({ store, site: 'golden', channel, port: 0, log() {} });
    servers.push(server);
    return server.address().port;
  };

  test('the old SiteHistory lists the same committed live history as the current one', async () => {
    const { SiteHistory: OldSiteHistory } = await old('history/chain.js');
    const current = await new SiteHistory({ site: 'golden', store: run.store }).page({ limit: 50 });
    const previous = await new OldSiteHistory({ site: 'golden', store: oldStore }).page({ limit: 50 });
    assert.ok(current.entries.length >= 5, 'the golden sequence has a real history');
    assert.deepEqual(previous, current);
  });

  for (const channel of ['live', 'preview']) {
    test(`the old origin serves the same ${channel} pages and assets (status, ETag, type, body)`, async () => {
      const { startOrigin: oldStartOrigin } = await old('origin/server.js');
      const now = await serve(startOrigin, run.store, channel);
      const then = await serve(oldStartOrigin, oldStore, channel);
      const home = await get(now, '/');
      assert.equal(home.status, 200);
      const code = /\/code\/(cd_[0-9a-f]{64})\//.exec(home.body)?.[1];
      assert.ok(code, 'the page references its code release');
      for (const pathname of [...PAGES, `/code/${code}/styles/styles.css`, `/code/${code}/scripts/components.js`]) {
        assert.deepEqual(await get(then, pathname), await get(now, pathname), `${channel} ${pathname}`);
      }
    });
  }

  test('the old publisher reads the current state database and refs: same live, preview and operations', async () => {
    const { createPublisher: oldCreatePublisher } = await old('publish/index.js');
    const dbPath = path.join(run.dir, 'state', 'publisher.sqlite');
    const copy = path.join(run.dir, 'state-old', 'publisher.sqlite');
    await cp(path.join(run.dir, 'state'), path.dirname(copy), { recursive: true });
    const current = await createPublisher({ store: run.store, dbPath, cwd: run.ws, settleDelayMs: 0, site: 'golden' });
    const previous = await oldCreatePublisher({ store: oldStore, dbPath: copy, cwd: run.ws, settleDelayMs: 0, site: 'golden' });
    try {
      const now = await current.status();
      const then = await previous.status();
      assert.deepEqual(then.live, now.live);
      assert.deepEqual(then.preview, now.preview);
      assert.deepEqual(then.operations.map((o) => [o.kind, o.state, o.site_release]), now.operations.map((o) => [o.kind, o.state, o.site_release]));
      assert.deepEqual(await previous.previewVersion(), await current.previewVersion());
    } finally {
      current.close();
      previous.close();
    }
  });

  test('the old publisher works on a database whose old operations lost their lists', async () => {
    const { createPublisher: oldCreatePublisher } = await old('publish/index.js');
    const stateOf = (name) => path.join(run.dir, name, 'publisher.sqlite');
    for (const name of ['state-whole', 'state-cleaned']) {
      await cp(path.join(run.dir, 'state'), path.join(run.dir, name), { recursive: true });
    }
    const { operations } = await cleanDatabase(stateOf('state-cleaned'), 'golden');
    assert.ok(operations > 0, 'some operations lost their lists');
    const settings = { store: oldStore, cwd: run.ws, settleDelayMs: 0, site: 'golden' };
    const whole = await oldCreatePublisher({ ...settings, dbPath: stateOf('state-whole') });
    const cleaned = await oldCreatePublisher({ ...settings, dbPath: stateOf('state-cleaned') });
    try {
      assert.deepEqual((await cleaned.recover()).operations, []);
      assert.deepEqual(await cleaned.previewVersion(), await whole.previewVersion());
      // The rows of a newer engine have one column more, which the older one passes on.
      const rows = (status) => status.operations.map(({ details_removed_at: _at, ...row }) => row);
      const [now, then] = [await cleaned.status(), await whole.status()];
      assert.deepEqual({ ...now, operations: rows(now) }, { ...then, operations: rows(then) });
      const made = await cleaned.preview({ requestedBy: 'golden' });
      assert.ok(['committed', 'done'].includes(made.state), JSON.stringify(made));
    } finally {
      whole.close();
      cleaned.close();
    }
  });
});
