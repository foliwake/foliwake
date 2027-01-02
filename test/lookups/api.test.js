// Collections in core and the command line (docs/contracts/releases-delivery.md §3.10), over a real site on a folder
// store: preview, changes, publication, status, withdrawing and taking it back; and who may do it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { coreRouter } from '../../dist/core/router.js';
import { createCallerFactory } from '../../dist/core/trpc.js';
import { classMayCall } from '../../dist/http/key-classes.js';
import { asRole, coreErrorOf } from '../core/helpers.js';
import { configuredSite } from './configured-site.js';
import { recipe, T } from './lookup-site.js';

const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));
const keysOf = ({ added, changed, removed }) => [added.keys, changed.keys, removed.keys];

test(
  'a collection through core: preview, changes, publication, status, withdrawing by command and back',
  T,
  async (t) => {
    const { config, rows, runtime, core, finished } = await configuredSite(t);
    const call = { site: 'kitchen' };
    const status = async () => core.sites.status({ ...call, operations: 'none' });
    const preview = async (pages, more = {}) => {
      const expect = { preview: (await status()).preview?.site_release ?? null };
      return (await finished(await core.channels.preview({ ...call, pages, expect, ...more }))).siteRelease;
    };
    const publish = (reviewed, more = {}) =>
      core.channels.publish({ ...call, pages: [], collections: ['recipes'], expect: { preview: reviewed }, ...more });

    const first = await preview(null);
    const [waiting] = (await core.channels.changes({ ...call, preview: first })).collections;
    assert.deepEqual(
      [waiting.name, waiting.live, waiting.isPublic, waiting.isWithdrawn],
      ['recipes', null, true, false],
    );
    await finished(await publish(first));
    const [live] = (await status()).collections;
    assert.deepEqual([live.version, live.count, live.versions, live.withdrawn], [waiting.preview, 3, 1, 0]);
    assert.equal(live.waiting, null);

    await rows([recipe('soup', 'Changed'), recipe('bread', 'Bread'), recipe('cake', 'Cake')]);
    const second = await preview([], { collections: ['recipes'] });
    const changes = await core.channels.changes({ ...call, preview: second });
    assert.deepEqual(keysOf(changes.collections[0]), [['home/cake'], ['home/soup'], ['inn/10']]);
    const detailed = await core.channels.changes({ ...call, preview: second, detail: true });
    assert.deepEqual(detailed.collections, changes.collections);
    assert.deepEqual(keysOf((await status()).collections[0].waiting), keysOf(changes.collections[0]));
    await finished(await publish(second));
    const { site_release: before, parent } = (await status()).live;
    const plan = await core.channels.rollbackChanges({ ...call, before });
    assert.deepEqual([plan.to, plan.pages, plan.code.changes, plan.collections], [parent, [], false, ['recipes']]);
    assert.ok(!('collections' in (await core.channels.rollbackChanges({ ...call, to: before }))));

    const all = await core.channels.withdrawChanges({ ...call, collection: 'recipes' });
    const old = all.versions.find(({ version }) => version === live.version);
    assert.deepEqual([all.versions.length, old.records, old.isCurrent], [2, 3, false]);
    const mine = { ...call, collection: 'recipes', versions: [old.version], expect: { live: all.live } };
    const asCi = createCaller(runtime, { grant: asRole('acme', 'ci', { live: true }) });
    const asDeveloper = createCaller(runtime, { grant: asRole('acme', 'developer') });
    const ofPages = createCallerFactory(coreRouter)({
      runtime,
      grant: asRole('acme', 'author'),
      keyMayCall: (procedure) => classMayCall('extension', procedure),
    });
    const third = await preview([], { collections: ['recipes'], ...(await rows([recipe('soup', 'Waiting')])) });
    const seen = await ofPages.channels.changes({ ...call, preview: third });
    assert.deepEqual([seen.preview, 'collections' in seen], [third, false], 'a key of pages sees no key of a record');
    assert.equal((await core.channels.changes({ ...call, preview: third })).collections.length, 1);
    for (const [caller, code] of [
      [asCi, 'ROLE_FORBIDS'],
      [asDeveloper, 'ROLE_FORBIDS'],
      [ofPages, 'KEY_FORBIDS'],
    ]) {
      assert.equal((await coreErrorOf(caller.channels.withdraw(mine))).coreError.code, code);
      const publication = { ...call, pages: [], collections: ['recipes'], expect: { preview: third } };
      assert.equal((await coreErrorOf(caller.channels.publish(publication))).coreError.code, code);
    }

    const { code_release: code } = (await status()).preview;
    const commit = { ...call, expect: { preview: third, code }, collections: ['recipes'] };
    const ofCode = (await coreErrorOf(asCi.migration.commit(commit))).coreError;
    assert.equal(ofCode.code, 'ROLE_FORBIDS', 'who may release code alone brings no new data');

    const command = async (...words) => {
      const args = [CLI, 'collection', 'withdraw', 'recipes', ...words, '--json', '--config', config];
      return JSON.parse((await promisify(execFile)(process.execPath, args, { timeout: 60_000 })).stdout);
    };
    assert.deepEqual((await command()).plan, all);
    const unasked = await command('--version', old.version).catch((error) => error);
    assert.equal(unasked.code, 2, 'without a terminal it needs --yes');
    const made = await command('--version', old.version, '--yes');
    assert.equal(made.result.state, 'done', JSON.stringify(made));
    assert.equal((await status()).collections[0].withdrawn, 1);
    const { live: now } = await core.channels.withdrawChanges({ ...call, collection: 'recipes' });
    const late = await core.channels.withdraw(mine);
    const refused = await core.operations.wait({ ...call, id: late.id, until: 'delivery', timeoutMs: 60_000 });
    assert.equal(refused.error.code, 'PUBLISH_SUPERSEDED', 'live moved on since it was read');
    await finished(await core.channels.withdraw({ ...mine, undo: true, expect: { live: now } }));
    assert.equal((await status()).collections[0].withdrawn, 0);
  },
);

test('requests that mean nothing are refused before any work', T, async () => {
  const caller = createOperatorCaller({});
  const expect = { preview: `sr_${'0'.repeat(32)}` };
  const input = { site: 'kitchen', expect };
  const bad = [
    caller.channels.preview({ ...input, pages: null, collections: ['recipes'] }),
    caller.channels.preview({ ...input, pages: [] }),
    caller.channels.publish({ ...input, pages: [] }),
    caller.channels.publish({ ...input, pages: [], collections: ['../recipes'] }),
    caller.channels.withdraw({
      site: 'kitchen',
      collection: 'recipes',
      versions: [],
      expect: { live: expect.preview },
    }),
    caller.channels.withdrawChanges({ site: 'kitchen', collection: 'recipes', versions: ['cp_1'] }),
  ];
  for (const request of bad) assert.equal((await coreErrorOf(request)).coreError.category, 'invalid');
});
