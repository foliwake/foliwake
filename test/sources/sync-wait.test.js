// One sync of a source at a time (SyncOptions.waitForRunning, src/sources/sync-wait.ts): the busy
// check and the attempt's reservation happen under one state lease, so simultaneous starters
// never overlap; a waiter can be cancelled; a waiter that runs out of time fails SOURCE_SYNC_BUSY
// without starting.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { syncSource } from '../../dist/sources/coordinator.js';
import { NO_PUBLISHED, installPlugins, makeSite, registryOf, removeDir, tempDir, writeFixturePages } from './helpers.js';

const TOKEN = 'sync-wait-token';
let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('sync-wait-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(() => Promise.all([deployment, ...dirs].map(removeDir)));

async function prepare() {
  const dir = await tempDir('sync-wait');
  dirs.push(dir);
  await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: TOKEN, items: [{ nativeId: 'a', path: '/docs/a', title: 'A', body: 'A.' }] });
  const site = makeSite({ dir, sources: [{ id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './up/pages.json' }, credentials: { token: 'DOCS_TOKEN' } }], registry });
  const sync = (options = {}) => syncSource(site, 'docs', { registry, env: { DOCS_TOKEN: TOKEN }, publishedPages: NO_PUBLISHED, waitForRunning: true, ...options });
  const attempts = () => {
    const db = new DatabaseSync(site.dbPath, { readOnly: true });
    try {
      return db.prepare("SELECT sequence, status, started_at, finished_at FROM source_attempts WHERE source = 'docs' ORDER BY sequence").all();
    } finally {
      db.close();
    }
  };
  return { site, sync, attempts };
}

/** A sync held inside its run (at beforeSelect) until release(). */
function held(sync) {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let accepted;
  const inside = new Promise((resolve) => (accepted = resolve));
  const done = sync({ hooks: { beforeSelect: () => (accepted(), gate) } });
  return { done, inside, release };
}

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

describe('waitForRunning', () => {
  test('simultaneous starters and several waiters run one after another, never overlapping', async () => {
    const { sync, attempts } = await prepare();
    const slow = { hooks: { beforeSelect: () => tick(150) } };
    const results = await Promise.all([sync(slow), sync(slow), sync(slow), sync(slow)]);
    for (const r of results) assert.ok(['selected', 'unchanged'].includes(r.status), `${r.code}: ${r.message}`);
    const rows = attempts();
    assert.equal(rows.length, 4);
    for (let i = 1; i < rows.length; i += 1) assert.ok(rows[i].started_at >= rows[i - 1].finished_at, `attempt ${rows[i].sequence} started before ${rows[i - 1].sequence} finished: ${JSON.stringify(rows)}`);
  });

  test('a waiting sync can be cancelled: nothing is reserved, the running one is unaffected', async () => {
    const { sync, attempts } = await prepare();
    const holder = held(sync);
    await holder.inside;
    const controller = new AbortController();
    const waiter = sync({ signal: controller.signal });
    await tick(300);
    controller.abort();
    const cancelled = await waiter;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.code, 'SOURCE_CANCELLED');
    assert.equal(cancelled.attempt, null, 'no attempt was reserved');
    holder.release();
    assert.equal((await holder.done).status, 'selected');
    assert.equal(attempts().length, 1);
  });

  test('a waiter that runs out of time fails SOURCE_SYNC_BUSY and never runs alongside', async () => {
    const { sync, attempts } = await prepare();
    const holder = held(sync);
    await holder.inside;
    const late = await sync({ timeoutMs: 400 });
    assert.equal(late.status, 'failed');
    assert.equal(late.code, 'SOURCE_SYNC_BUSY');
    assert.equal(late.attempt, null);
    assert.equal(attempts().length, 1, 'only the holder has an attempt');
    holder.release();
    assert.equal((await holder.done).status, 'selected');
  });

  test('without waitForRunning (engine default) syncs may overlap, as before', async () => {
    const { sync } = await prepare();
    const holder = held(sync);
    await holder.inside;
    const other = await sync({ waitForRunning: false });
    assert.ok(['selected', 'unchanged'].includes(other.status), `${other.code}: ${other.message}`);
    holder.release();
    await holder.done;
  });
});
