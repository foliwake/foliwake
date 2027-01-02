// Withdrawing versions of a lookup (docs/contracts/releases-delivery.md §3.10): 410 everywhere from the commit on;
// what later operations do with the list; taking it back; kills and two publishers.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withdrawalPlan } from '../../dist/operations/lookup-withdrawal.js';
import { HookCrash } from '../../dist/publish/errors.js';

import { done, recipe, recipesCollection, T, withSite } from './lookup-site.js';
import { by, historyOf, preparedCode, previewed, publish, published, withdraw } from './publishing.js';
import { errorOf, served } from './serving.js';

const GONE = [410, 'withdrawn'];
const NEVER = `cp_${'0'.repeat(64)}`;
const withdrawnOf = async (site) => (await historyOf(site)).withdrawn.map((item) => item.version);

test(
  'a withdrawn version answers 410 at every address, the others go on; the current one goes on too',
  T,
  withSite({}, async (site) => {
    const one = await published(site);
    const two = await published(site, [recipe('soup', 'Second')]);
    const before = await site.release('live');
    await served(site.store, async (get) => {
      const first = `/data/recipes/${one.version}`;
      assert.equal((await get(`${first}/en/home/soup.json`)).status, 200);
      const made = await withdraw(site, [one.version]);
      done(made);
      const places = ['/en/home/soup.json', '/en/home.json', '/de/home.json?keys=soup', '/en/inn/10.json', '/fr.json'];
      for (const place of places) {
        const answer = await get(first + place);
        assert.deepEqual(errorOf(answer), GONE, place);
        assert.equal(answer.headers.get('cache-control'), 'no-store');
      }
      assert.equal((await get(`/data/recipes/${two.version}/en/home/soup.json`)).status, 200);
      assert.equal((await get('/data/recipes.json')).json().version, two.version);
    });
    const live = await site.release('live');
    assert.deepEqual(live.operation.collections, ['recipes']);
    assert.equal(live.operation.kind, 'collection_withdraw');
    assert.equal(live.content_release, before.content_release, 'no page changes');
    const [operation] = (await site.publisher.status()).operations.filter((o) => o.kind === 'collection_withdraw');
    assert.deepEqual(operation.collections, ['recipes']);
  }),
);

test(
  'the withdrawn current version: nothing is current, and it is not published again before --undo',
  T,
  withSite({}, async (site) => {
    const preview = await previewed(site);
    done(await publish(site, preview));
    const { version } = await site.entry('live');
    const made = await withdraw(site, [version]);
    done(made);
    assert.match(made.message, /no current version until its next publication/);
    assert.deepEqual(Object.keys(await site.entry('live')).sort(), ['history', 'target']);
    await served(site.store, async (get) => {
      assert.deepEqual(errorOf(await get('/data/recipes.json')), [404, 'not_published']);
      assert.deepEqual(errorOf(await get(`/data/recipes/${version}/en/home.json`)), GONE);
    });
    await served(
      site.store,
      async (get) => {
        assert.deepEqual(errorOf(await get('/data/recipes.json')), [404, 'not_published'], 'the preview follows live');
        assert.deepEqual(errorOf(await get(`/data/recipes/${version}/en/home.json`)), GONE);
      },
      { channel: 'preview' },
    );
    assert.equal((await publish(site, preview)).code, 'LOOKUP_VERSION_WITHDRAWN');
    assert.equal((await publish(site, await previewed(site))).code, 'LOOKUP_VERSION_WITHDRAWN');
    const [state] = (await site.publisher.status()).collections;
    assert.deepEqual([state.version, state.versions, state.withdrawn], [null, 1, 1]);
    assert.equal(state.waiting.isWithdrawn, true);

    done(await withdraw(site, [version], { undo: true }));
    assert.equal((await site.release('live')).operation.undo, true);
    assert.deepEqual(await withdrawnOf(site), []);
    await served(site.store, async (get) => {
      assert.equal((await get(`/data/recipes/${version}/en/home/soup.json`)).status, 200);
    });
    done(await publish(site, await previewed(site)));
    assert.equal((await site.entry('live')).version, version);
  }),
);

test(
  'a full rollback and new code keep the list; the rollback goes on without the withdrawn version',
  T,
  withSite({}, async (site) => {
    const one = await published(site);
    const { site_release: first } = await site.json('refs/live.json');
    const two = await published(site, [recipe('soup', 'Second')]);
    done(await withdraw(site, [one.version]));
    const back = await site.publisher.rollback({ ...by, to: first });
    done(back);
    assert.match(back.message, /was withdrawn, so it is not live again/);
    assert.deepEqual(await withdrawnOf(site), [one.version]);
    assert.equal((await site.entry('live')).version, undefined);
    done(await publish(site, await previewed(site)));
    assert.equal((await site.entry('live')).version, two.version);
    await site.workspace.write('collections/recipes.json', JSON.stringify(recipesCollection({ fields: ['title'] })));
    await site.workspace.commit('fewer fields');
    const prepared = await site.publisher.prepareCode(by);
    done(prepared);
    done(await site.publisher.promoteCode({ ...by, codeRelease: prepared.codeRelease }));
    assert.deepEqual(await withdrawnOf(site), [one.version]);
  }),
);

test(
  'the plan names versions, dates and records: all of them, or those with a field',
  T,
  withSite({}, async (site) => {
    const one = await published(site);
    await site.workspace.write('collections/recipes.json', JSON.stringify(recipesCollection({ fields: ['title'] })));
    await site.workspace.commit('fewer fields');
    const prepared = await site.publisher.prepareCode(by);
    done(await site.publisher.promoteCode({ ...by, codeRelease: prepared.codeRelease }));
    const two = await site.entry('live');
    const plan = (more) => withdrawalPlan(site.store, { collection: 'recipes', undo: false, ...more });
    const all = await plan({});
    const told = all.versions.map(({ version, records, isCurrent }) => [version, records, isCurrent]);
    assert.deepEqual(told, [
      [one.version, 3, false],
      [two.version, 3, true],
    ]);
    assert.equal(all.target, '/data/recipes');
    assert.ok(all.versions.every(({ liveFrom, withdrawnAt }) => Date.parse(liveFrom) && withdrawnAt === null));
    const withHint = (await plan({ field: 'hint' })).versions.map((item) => item.version);
    assert.deepEqual(withHint, [one.version]);
    done(await withdraw(site, withHint));
    assert.deepEqual((await plan({ field: 'hint' })).versions, []);
    const [gone] = (await plan({ undo: true })).versions;
    assert.ok(gone.version === one.version && Date.parse(gone.withdrawnAt));
    await assert.rejects(plan({ versions: [NEVER] }), { code: 'PUBLISH_BAD_REQUEST' });
    await assert.rejects(plan({ collection: 'events' }), { code: 'PUBLISH_BAD_REQUEST' });
    await assert.rejects(plan({ collection: 'constructor' }), { code: 'PUBLISH_BAD_REQUEST' });
  }),
);

test(
  'what is refused, and what is nothing to do: live stays as it is',
  T,
  withSite({}, async (site) => {
    const { version } = await published(site);
    const live = await site.json('refs/live.json');
    const codeOf = async (versions, more) => (await withdraw(site, versions, more)).code;
    assert.equal(await codeOf([NEVER]), 'PUBLISH_BAD_REQUEST');
    assert.equal(await codeOf([version, NEVER]), 'PUBLISH_BAD_REQUEST');
    assert.equal(await codeOf([]), 'PUBLISH_BAD_REQUEST');
    assert.equal(await codeOf([version], { collection: 'events' }), 'PUBLISH_BAD_REQUEST');
    assert.equal(await codeOf([version], { expectLive: undefined }), 'PUBLISH_BAD_REQUEST');
    assert.equal(await codeOf([version], { expectLive: `sr_${'0'.repeat(32)}` }), 'PUBLISH_SUPERSEDED');
    assert.equal((await withdraw(site, [version], { undo: true })).state, 'noop');
    assert.deepEqual(await site.json('refs/live.json'), live);
  }),
);

/** A publisher that dies at a hook while it withdraws; afterwards another one over the same state recovers. */
async function killedAt(site, hook, version) {
  await site.reopen({ hooks: { [hook]: () => Promise.reject(new HookCrash('killed')) } });
  await withdraw(site, [version]).catch((error) => assert.ok(error instanceof HookCrash, String(error)));
  await site.reopen({});
  await site.publisher.recover();
}

test(
  'killed before the live write, nothing is withdrawn or all of it; after it, recovery finishes the purge',
  T,
  withSite({}, async (site) => {
    const { version } = await published(site);
    await killedAt(site, 'afterPrepared', version);
    assert.deepEqual(await withdrawnOf(site), []);
    await killedAt(site, 'afterCas', version);
    assert.deepEqual(await withdrawnOf(site), [version]);
    await site.publisher.runInvalidations({ waitMs: 1_000 });
    const purges = site.publisher.purgeLog();
    assert.ok(
      purges.some((entry) => entry.all_mutable === 1 || entry.allMutable === true),
      'everything mutable is cleared',
    );
    done(await withdraw(site, [version], { undo: true }));
    await killedAt(site, 'beforeCas', version);
    assert.deepEqual(await withdrawnOf(site), [version], 'the prepared write is sent again');
  }),
);

test(
  'a withdrawal and a publication at once: the first one stands, and no withdrawn version comes back',
  T,
  withSite({}, async (site) => {
    const one = await published(site);
    const next = await previewed(site, [recipe('soup', 'Next')]);
    const other = await site.another();
    try {
      let interfere = () => publish({ publisher: other }, next);
      const hooks = { beforeCas: async () => (await interfere(), (interfere = async () => {})) };
      await site.reopen({ hooks });
      const late = await withdraw(site, [one.version]);
      assert.deepEqual([late.state, late.code], ['superseded', 'PUBLISH_SUPERSEDED']);
      assert.deepEqual(await withdrawnOf(site), []);

      const again = await previewed(site, [recipe('soup', 'Soup again')]);
      const live = await site.entry('live');
      interfere = async () => done(await withdraw({ ...site, publisher: other }, [one.version, live.version]));
      const publication = await publish(site, again);
      const ended = [publication.state, publication.code];
      assert.deepEqual(ended, ['conflict', 'PUBLISH_CONFLICT'], JSON.stringify(publication));
      assert.deepEqual(await withdrawnOf(site), [one.version, live.version]);

      interfere = async () => done(await withdraw({ ...site, publisher: other }, [one.version], { undo: true }));
      done(await site.publisher.publish({ ...by, pages: ['help'], expect: { preview: again } }));
      assert.deepEqual(await withdrawnOf(site), [live.version], 'pages go live over the withdrawal and keep the list');
    } finally {
      other.close();
    }
  }),
);

test(
  'after a withdrawal every new request is answered 410, also while an older one still waits for the storage',
  T,
  withSite({}, async (site) => {
    const { store } = site;
    const { version } = await published(site);
    const path = `/data/recipes/${version}/en/home/soup.json`;
    for (const channel of ['live', 'preview']) {
      let reached;
      let letGo;
      const isReached = new Promise((resolve) => (reached = resolve));
      const released = new Promise((resolve) => (letGo = resolve));
      const slow = {
        ...store,
        get: async (key, ...more) => {
          const object = await store.get(key, ...more);
          if (!key.startsWith('lookups/files/')) return object;
          reached();
          await released;
          return object;
        },
      };
      const answers = async (get) => {
        const waiting = get(path);
        await isReached;
        done(await withdraw(site, [version]));
        assert.deepEqual(errorOf(await get(path)), GONE, channel);
        letGo();
        assert.equal((await waiting).status, 200, 'it is answered as live was when it began');
        assert.deepEqual(errorOf(await get(path)), GONE, 'with everything in memory');
      };
      await served(slow, answers, { channel });
      done(await withdraw(site, [version], { undo: true }));
    }
  }),
);

test(
  'a withdrawn version is not answered by a preview that has it at another address',
  T,
  withSite({}, async (site) => {
    const codeRelease = await preparedCode(site, {
      'collections/recipes.json': recipesCollection({ target: '/data/food' }),
    });
    const names = { collections: ['recipes'] };
    const migration = await site.publisher.prepareMigration({ ...by, codeRelease, add: ['help'], ...names });
    done(migration);
    done(await publish(site, migration.siteRelease));
    const { target, version } = await site.entry('live');
    assert.equal(target, '/data/recipes');
    assert.deepEqual(
      [(await site.entry('preview')).target, (await site.entry('preview')).version],
      ['/data/food', version],
    );
    done(await withdraw(site, [version]));
    const answers = async (get) => {
      assert.deepEqual(errorOf(await get(`/data/food/${version}/en/home/soup.json`)), GONE);
      assert.deepEqual(errorOf(await get('/data/food.json')), [404, 'not_published']);
    };
    await served(site.store, answers, { channel: 'preview' });
  }),
);
