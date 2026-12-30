// Recovery after a stop between the publisher and core: the publication is done, its operation is still open. What
// recovery says of it comes from the whole intent; one whose lists were removed is refused, never guessed. (The rule
// of `foliwake operation gc` leaves such a site alone.) A pending delivery needs only the facts.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { recoverSite } from '../../dist/core/operations/recover.js';
import { insertLink, openOperationTable } from '../../dist/core/operations/table.js';
import { openDatabase } from '../../dist/publish/db.js';
import { reduceRows } from '../operations/reduced-rows.js';
import { recoverUnderLock } from './publisher-recovery.js';

const site = { id: 'acme', org: 'acme-org', privateValues: { words: [] } };
const AT = '2026-05-01T10:00:00.000Z';

let dir;
let settings;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'recover-details-'));
});
after(() => rm(dir, { recursive: true, force: true }));
beforeEach(() => {
  const dbPath = path.join(dir, `${Math.random().toString(16).slice(2)}.sqlite`);
  settings = { id: 'acme', dbPath, stateDir: dir, lockWaitMs: 2000 };
});

const runtime = () => ({
  logDetail: () => {},
  sites: async () => [site],
  siteSettings: async () => settings,
  openPublisher: async () => ({
    recover: (options) => recoverUnderLock(settings, options),
    runInvalidations: async () => ({ processed: 0, pending: 0 }),
    status: async () => ({ live: null, pendingInvalidations: 0 }),
    close: () => {},
  }),
  openBranches: async () => ({ recover: async () => [], close: () => {} }),
});

/** An operation whose process is gone, with these intents linked to it in this order. */
async function stopped(kind, intents) {
  const table = await openOperationTable(settings.dbPath);
  const request = { kind, org: 'acme-org', site: 'acme', input: {}, principal: 'operator:cli', idempotencyKey: null };
  const now = new Date();
  const { row } = table.accept({ ...request, requestHash: 'h', leaseUntil: Date.now() + 60_000, now });
  const { id } = row.operation;
  const gone = { host: 'elsewhere', pid: 1, start: null };
  const generation = table.claim(id, { state: 'queued', generation: 0 }, gone, Date.now() - 1);
  const engine = openDatabase(settings.dbPath, (db, intent) => insertLink(db, id, 'intent', intent.operation_id));
  for (const { state, ...intent } of intents) engine.insertIntent(intent, state, AT);
  engine.close();
  return { table, id, generation };
}

const intentOf = (id, kind, state = 'done') => ({
  operation_id: id,
  kind,
  site: 'acme',
  channel: kind === 'preview' ? 'preview' : 'live',
  pages: ['home'],
  selected: [],
  snapshot: [{ page_id: 'home', path: '/' }],
  target: { generation: 3, site_release: `sr_${id}`, code_release: 'cd_x' },
  invalidation: { state: kind === 'preview' ? 'not_required' : 'acknowledged' },
  state,
});

const WORK = {
  'a preview': ['preview', [intentOf('op_p', 'preview')]],
  'release 1 and the preview after it': ['preview', [intentOf('op_1', 'code_release'), intentOf('op_p', 'preview')]],
  'a publication tried again': [
    'publish',
    [intentOf('op_a', 'content_publish', 'conflict'), intentOf('op_b', 'content_publish')],
  ],
};

for (const [name, [kind, intents]] of Object.entries(WORK)) {
  test(`${name}, done before core knew: settled from the whole intents`, async () => {
    const { table, id } = await stopped(kind, intents);
    try {
      const { operations } = await recoverSite(runtime(), site, { waitMs: null });
      const settled = operations.find((operation) => operation.id === id);
      assert.equal(settled.state, 'succeeded', JSON.stringify(settled));
      assert.equal(settled.result.siteRelease, intents.at(-1).target.site_release);
      if (kind === 'preview') assert.match(settled.result.warnings.join(), /What its pages warned of/);
    } finally {
      table.close();
    }
  });

  test(`${name}, without its lists: refused, and the operation stays open for a next run`, async () => {
    const { table, id } = await stopped(kind, intents);
    try {
      assert.equal(reduceRows(settings.dbPath).operations, intents.length);
      const refused = recoverSite(runtime(), site, { waitMs: null });
      await assert.rejects(refused, { code: 'OPERATION_DETAILS_REMOVED' });
      const { operation, leaseUntil } = table.get('acme', id);
      assert.deepEqual([operation.state, operation.result, leaseUntil], ['running', undefined, 0]);
    } finally {
      table.close();
    }
  });
}

test('an operation that cannot be recovered does not hold up the others', async () => {
  const lost = await stopped('preview', [intentOf('op_lost', 'preview')]);
  lost.table.close();
  reduceRows(settings.dbPath);
  const other = await stopped('preview', [intentOf('op_other', 'preview')]);
  const waiting = await stopped('publish', [intentOf('op_live', 'content_publish')]);
  const { table } = waiting;
  try {
    const outcome = { state: 'succeeded', result: {}, delivery: { state: 'pending' } };
    table.finish(waiting.id, waiting.generation, outcome, new Date());
    await assert.rejects(recoverSite(runtime(), site, { waitMs: null }), { code: 'OPERATION_DETAILS_REMOVED' });
    const stateOf = (id) => table.get('acme', id).operation.state;
    assert.deepEqual([stateOf(lost.id), stateOf(other.id)], ['running', 'succeeded']);
    assert.deepEqual(table.get('acme', waiting.id).operation.delivery, { state: 'done' });
  } finally {
    table.close();
    other.table.close();
  }
});

test('a pending delivery is settled from the facts, with and without the lists', async () => {
  for (const isReduced of [false, true]) {
    settings.dbPath = path.join(dir, `delivery-${isReduced}.sqlite`);
    const { table, id, generation } = await stopped('publish', [intentOf('op_l', 'content_publish')]);
    try {
      table.finish(id, generation, { state: 'succeeded', result: {}, delivery: { state: 'pending' } }, new Date());
      if (isReduced) reduceRows(settings.dbPath);
      const { operations } = await recoverSite(runtime(), site, { waitMs: null });
      assert.deepEqual(
        operations.map((operation) => operation.delivery),
        [{ state: 'done' }],
      );
    } finally {
      table.close();
    }
  }
});
