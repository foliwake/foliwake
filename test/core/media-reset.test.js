// One lifetime of a site's storage (docs/contracts/media-catalog.md §2.4, §8): a version is saved only over bytes the
// storage holds at that moment, and nothing of a catalog can reach a storage that was reset. Real resets of real sites
// against another server process, on the local SeaweedFS behind a proxy that holds single requests.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { drainBounds } from '../../dist/operations/storage-move/drain.js';
import { bucketAdmin, deleteBounds } from '../../dist/store/bucket-admin.js';
import { openStore } from '../../dist/store/index.js';
import { ENTRY_KEY, ROOT_KEY } from '../catalog/journal-helpers.js';
import { mediaProcess, resetProcess } from './media-process.js';
import { mediaSites, newRequest, png, settled } from './media-site.js';
import { finished, skipStore } from './storage-move-site.js';

const RECEIPT = /^file-facts\//;
const BINDING = /^site\.json$/;
const GENESIS = /^catalog\/v1\/genesis\.json$/;

/** Where the create stops while the reset runs, and which of the two must be refused. */
const RACES = [
  {
    name: 'the create found its receipt',
    hold: ['GET', RECEIPT, { at: 'answer' }],
    create: 'created',
    reset: 'RESET_STORAGE_CATALOG',
  },
  {
    name: 'the create checked the bytes and wrote the receipt',
    hasReceipt: false,
    hold: ['PUT', RECEIPT, { at: 'answer' }],
    create: 'created',
    reset: 'RESET_STORAGE_CATALOG',
  },
  {
    name: 'the create has read its settings only',
    hold: ['GET', BINDING, { at: 'answer' }],
    create: 'MEDIA_FILE_NOT_STORED',
    reset: 'succeeded',
  },
];

/** The write of a founding that is on its way when its server is killed. */
const LATE = [
  ['the opening', ENTRY_KEY],
  ['genesis', GENESIS],
  ['the founding root', ROOT_KEY],
];

const ids = [...RACES.map((_, n) => `race${n}`), ...LATE.map((_, n) => `late${n}`), 'plain', 'stopped'];
let t;

const reset = async (site) => {
  const asked = t.operator.sites.resetStorage({ site, confirm: site, allowWorkingFolder: true });
  const done = await settled(asked.then((operation) => finished(t.operator, operation)));
  return done.refused?.code ?? done.error?.code ?? done.state;
};

const storeOf = async (site) => (await t.runtime.siteSettings(site)).store;
const codeOf = (answer) => answer.refused?.code ?? answer.outcome;

let colour = 0;
const createInput = async (site, path) => {
  const file = await t.upload(site, await png(16, 16, { r: 3, g: ++colour, b: 5 }));
  return { site, request: newRequest(), path, file };
};

/** Every version of the site's catalog names bytes its storage holds. */
async function requireBytes(site) {
  const store = openStore(await storeOf(site));
  const { items } = await t.author.media.list({ site });
  for (const { path, current } of items) {
    const { status } = await store.get(`private/${current.sha256}.${current.ext}`);
    assert.equal(status, 'ok', `the bytes of "${path}" are in the storage`);
  }
}

/** The site's catalog takes a change, in this process and in one that knows nothing of it. */
async function requireUsable(site) {
  const here = await settled(t.author.media.create(await createInput(site, 'after/here')));
  assert.equal(codeOf(here), 'created', JSON.stringify(here));
  const input = await createInput(site, 'after/elsewhere');
  const there = await mediaProcess(t.project.file, 'create', input).answer;
  assert.equal(codeOf(there), 'created', JSON.stringify(there));
}

describe('a reset of the storage and the media catalog', { skip: skipStore, timeout: 900_000 }, () => {
  before(async () => {
    t = await mediaSites({ ids, faulty: true });
  });
  after(() => {
    Object.assign(deleteBounds, { timeoutMs: 30_000 });
    Object.assign(drainBounds, { marginMs: 30_000 });
    return t?.close();
  });

  for (const [index, row] of RACES.entries()) {
    test(`a reset while a server creates the first item: ${row.name}`, { timeout: 180_000 }, async () => {
      const site = ids[index];
      const input = await createInput(site, 'race/one');
      if (row.hasReceipt === false) {
        await bucketAdmin(await storeOf(site)).remove([`file-facts/v1/${input.file.sha256}.json`]);
      }
      const held = t.proxy.hold(...row.hold);
      const server = mediaProcess(t.project.file, 'create', input);
      await held.reached;
      const ran = reset(site);
      // Either the reset ends, or it waits for the lease of the create, whose store call gives up after 10 seconds.
      await Promise.race([ran, new Promise((resolve) => setTimeout(resolve, 7_500))]);
      await held.land();
      const got = codeOf(await server.answer);
      const ended = await ran;
      t.proxy.clear();
      await requireBytes(site);
      assert.deepEqual([got, ended], [row.create, row.reset]);
      await requireUsable(site);
    });
  }

  for (const [index, [name, key]] of LATE.entries()) {
    test(`${name} of a killed server lands after a reset was asked for`, { timeout: 180_000 }, async () => {
      const site = ids[RACES.length + index];
      const held = t.proxy.hold('PUT', key);
      const server = mediaProcess(t.project.file, 'create', await createInput(site, 'late/one'));
      await held.reached;
      await server.kill();
      const plan = await t.operator.sites.resetStoragePlan({ site });
      const ended = await reset(site);
      assert.equal(await held.land(), 200, 'the late write landed');
      await requireUsable(site);
      assert.deepEqual([ended, plan.storageProblem?.code], ['RESET_STORAGE_CATALOG', 'RESET_STORAGE_CATALOG']);
    });
  }

  test('a delete of a stopped reset lands before the storage is used again', { timeout: 180_000 }, async () => {
    // What the service may take: the delete below lands well within it, and long after an undrained reset would end.
    Object.assign(deleteBounds, { timeoutMs: 5000 });
    Object.assign(drainBounds, { marginMs: 20_000 });
    const picture = await png(16, 16, '#abcdef');
    const file = await t.upload('stopped', picture);
    const late = t.proxy.hold('DELETE', /^private\//);
    const stopped = resetProcess(t.project.file, 'stopped');
    await late.reached;
    await stopped.kill();
    const landed = new Promise((resolve) => setTimeout(() => resolve(late.land()), 20_000));

    await t.operator.operations.recover({ site: 'stopped', waitMs: null });
    const early = await settled(t.operator.sites.adopt({ site: 'stopped' }));
    const ended = await reset('stopped');
    await t.upload('stopped', picture);
    const created = await t.author.media.create({ site: 'stopped', request: newRequest(), path: 'again/one', file });
    assert.equal(created.outcome, 'created');
    assert.ok([200, 204].includes(await landed), 'the late delete landed');
    await requireBytes('stopped');
    const elsewhere = await mediaProcess(t.project.file, 'get', { site: 'stopped', item: 'again/one' }).answer;
    assert.equal(elsewhere.versions[0].width, 16);
    assert.deepEqual([ended, early.refused?.code], ['succeeded', 'SITE_RESET_UNFINISHED']);
  });

  test('a site that never had a catalog is reset, and founds one afterwards', { timeout: 180_000 }, async () => {
    await t.upload('plain', await png(8, 8, '#123456'));
    assert.equal((await t.operator.sites.resetStoragePlan({ site: 'plain' })).storageProblem, null);
    assert.equal(await reset('plain'), 'succeeded');
    await requireUsable('plain');
    assert.equal(await reset('plain'), 'RESET_STORAGE_CATALOG');
    await requireBytes('plain');
  });
});
