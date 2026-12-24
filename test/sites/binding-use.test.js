// The `use` binding check (src/sites/binding-use.ts). Equivalence: on every combination of the bucket's site.json,
// the state binding and the live ref, each present, absent, of another site, invalid or failing to read, and with a
// populated publisher database, inspectBinding({ intent: 'use' }) and checkUseBinding() give what the check gave
// before (test/helpers/binding-oracle.js): the same report, or the same error. The one intended difference: the
// publisher database is never opened, so an unreadable one no longer comes before the refusal.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { StoreError } from '@foliwake/versioned-repository/store';

import { checkUseBinding, describeBinding, inspectBinding } from '../../dist/sites/binding.js';
import { storeReads } from '../../dist/sites/binding-checks.js';
import { oracleUseBinding } from '../helpers/binding-oracle.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'binding-use-'));
after(() => rm(ROOT, { recursive: true, force: true }));

const THIS = { site: 'blog', storage_target: 's3://bucket-a' };
const OTHER = { site: 'shop', storage_target: 's3://bucket-b' };
const STORE_STATES = ['absent', 'this', 'other', 'invalid', 'fails'];
const STATE_STATES = ['absent', 'this', 'other', 'invalid', 'fails'];
const LIVE_STATES = ['absent', 'present', 'fails'];

const record = (schema, owner) => ({ schema, ...owner, created_at: '2026-01-01T00:00:00.000Z', adopted: false });
const ok = (value) => ({ status: 'ok', body: Buffer.from(value), token: '"t"', contentType: 'application/json' });

/** A bucket whose site.json and refs/live.json are each in one of the states. */
function bucket(storeState, liveState) {
  const answers = {
    'site.json': {
      absent: null,
      this: JSON.stringify(record('site-binding/1', THIS)),
      other: JSON.stringify(record('site-binding/1', OTHER)),
      invalid: '{"schema":"something-else"}',
      fails: 'fails',
    }[storeState],
    'refs/live.json': { absent: null, present: '{"site_release":"x"}', fails: 'fails' }[liveState],
  };
  return {
    async get(key) {
      const answer = answers[key] ?? null;
      if (answer === 'fails') throw new StoreError('unavailable', `read ${key}: the store failed`);
      return answer === null ? { status: 'missing' } : ok(answer);
    },
  };
}

let count = 0;

/** A site whose state directory holds the binding in `state` and a publisher database with history. */
async function siteWith(state, { database = 'populated' } = {}) {
  const stateDir = path.join(ROOT, `state-${(count += 1)}`);
  await mkdir(stateDir, { recursive: true });
  const file = path.join(stateDir, 'site-binding.json');
  if (state === 'this') await writeFile(file, JSON.stringify(record('site-state-binding/1', THIS)));
  if (state === 'other') await writeFile(file, JSON.stringify(record('site-state-binding/1', OTHER)));
  if (state === 'invalid') await writeFile(file, '{not json');
  if (state === 'fails') await mkdir(file); // reading a directory fails with EISDIR
  const dbPath = path.join(stateDir, 'publisher.sqlite');
  if (database === 'populated') populate(dbPath);
  if (database === 'unreadable') await writeFile(dbPath, 'this is not a SQLite database');
  return { id: THIS.site, storageTarget: THIS.storage_target, stateDir, dbPath, store: { bucket: 'bucket-a' } };
}

function populate(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE operations (operation_id TEXT, kind TEXT, state TEXT, intent TEXT, created_at TEXT)');
  for (const id of ['op_1', 'op_2']) {
    db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?)').run(id, 'content_publish', 'done', '{}', '2026');
  }
  db.close();
}

async function outcome(check) {
  try {
    return { report: await check() };
  } catch (error) {
    return { error: { type: error.constructor.name, code: error.code ?? null, message: error.message } };
  }
}

const combinations = [];
for (const storeState of STORE_STATES) {
  for (const stateState of STATE_STATES) {
    for (const liveState of LIVE_STATES) combinations.push([storeState, stateState, liveState]);
  }
}

test(`equivalence over all ${combinations.length} combinations of the three reads`, async () => {
  const kinds = new Set();
  for (const [storeState, stateState, liveState] of combinations) {
    const store = bucket(storeState, liveState);
    const site = await siteWith(stateState);
    const label = `site.json ${storeState}, state ${stateState}, live ${liveState}`;
    const before = await outcome(() => oracleUseBinding({ store, site }));
    const viaInspect = await outcome(() => inspectBinding({ store, site, intent: 'use' }));
    const direct = await outcome(() => checkUseBinding(storeReads(store, site), site));
    assert.deepEqual(viaInspect, before, label);
    assert.deepEqual(direct, before, label);
    kinds.add(before.error ? `${before.error.type}:${before.error.code}` : 'report');
  }
  assert.deepEqual([...kinds].sort(), [
    'Error:EISDIR',
    'SiteBindingError:SITE_BINDING_CONFLICT',
    'SiteBindingError:SITE_NOT_ADOPTED',
    'SiteBindingError:SITE_STATE_CONFLICT',
    'StoreError:null',
    'report',
  ]);
});

test('the live ref is read and its failure propagates also when both bindings exist', async () => {
  const site = await siteWith('this');
  const failed = await outcome(() => checkUseBinding(storeReads(bucket('this', 'fails'), site), site));
  assert.equal(failed.error?.type, 'StoreError');
  const present = await checkUseBinding(storeReads(bucket('this', 'present'), site), site);
  assert.equal(present.live, true);
  assert.equal(present.database, null);
});

test('the publisher database is never opened: an unreadable one does not come before the refusal', async () => {
  const site = await siteWith('absent', { database: 'unreadable' });
  const store = bucket('this', 'present');
  const before = await outcome(() => oracleUseBinding({ store, site }));
  assert.notEqual(before.error?.type, 'SiteBindingError', 'the old check opened the database first');
  const after = await outcome(() => inspectBinding({ store, site, intent: 'use' }));
  assert.equal(after.error?.code, 'SITE_NOT_ADOPTED');
  assert.match(after.error.message, /is not bound to site "blog" although its bucket is/);
  const summary = await describeBinding({ store, site });
  assert.equal(summary.problem?.code, 'SITE_NOT_ADOPTED', 'status reports the refusal instead of failing');
});

test('a state directory whose database path is not a file is refused without touching it', async () => {
  const site = await siteWith('absent', { database: 'none' });
  await mkdir(site.dbPath); // copying a directory fails: the old check would have tried
  const after = await outcome(() => inspectBinding({ store: bucket('this', 'absent'), site, intent: 'use' }));
  assert.equal(after.error?.code, 'SITE_NOT_ADOPTED');
});

test('the state binding is read through the reads it is given, not from the state directory', async () => {
  const site = await siteWith('absent');
  const reads = { records: bucket('this', 'absent'), stateBinding: async () => record('site-state-binding/1', THIS) };
  const report = await checkUseBinding(reads, site);
  assert.equal(report.state.site, 'blog');
  assert.deepEqual(report.create, { store: false, state: false });
});
