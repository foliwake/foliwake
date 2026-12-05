// The core side of the dashboard's changes to live: `channels.rollbackChanges` (what a rollback would
// change, read before confirming), `sites.access` (which role may), and the existing `channels.rollback`
// and `channels.unpublish` the dashboard calls: the live version expected (refused when live moved on),
// the role (refused for a role that may not), a rollback that brings back content AND code, an unpublish,
// and who asked recorded with the version, as for the CLI. Real CLI and local store.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { SiteHistory, stateDatabaseLookup } from '../../dist/history/chain.js';
import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE, createAcceptanceEnv } from '../acceptance/helpers.js';
import { SITE_ID } from '../helpers/site-config.js';
import { asRole, coreErrorOf } from './helpers.js';

const SR0 = `sr_${'0'.repeat(32)}`;

describe('changes to live through core: plan, access, guards', { skip: SKIP_STORE, timeout: 300_000 }, () => {
  let acc;
  let runtime;
  /** Versions: 2 home+questions; 3 adds help; 4 new code, same content. */
  const v = {};
  const as = (role, live = false) => createCaller(runtime, { grant: asRole('default', role, { live }) });
  const admin = () => as('admin');
  const wait = (core, op) => core.operations.wait({ site: SITE_ID, id: op.id, until: 'commit', timeoutMs: 120_000 });
  const liveNow = async () => (await admin().sites.status({ site: SITE_ID })).live;

  before(async () => {
    acc = await createAcceptanceEnv();
    assert.equal((await acc.cli('code', 'prepare')).code, 0);
    assert.equal((await acc.cli('publish', 'home', 'questions')).code, 0);
    v.two = (await acc.cliJson('site', 'status')).live;
    assert.equal((await acc.cli('publish', 'help')).code, 0);
    v.three = (await acc.cliJson('site', 'status')).live;
    await acc.workspace.write('styles/styles.css', `${await acc.workspace.read('styles/styles.css')}\n/* code B */\n`);
    await acc.workspace.commit('code B');
    const codeB = (await acc.cliJson('code', 'prepare')).result.codeRelease;
    assert.equal((await acc.cli('code', 'release', codeB, '--expect', v.three.site_release)).code, 0);
    v.four = (await acc.cliJson('site', 'status')).live;
    runtime = createCliRuntime({ configFile: acc.env.FOLIWAKE_CONFIG, contentFolder: null, debug: false });
  });
  after(async () => {
    if (runtime) await closeCore(runtime);
    await acc?.dispose();
  });

  test('rollbackChanges: the pages and the code a rollback changes, compared with live now', async () => {
    const plan = await admin().channels.rollbackChanges({ site: SITE_ID, to: v.two.site_release });
    assert.equal(plan.live, v.four.site_release);
    assert.equal(plan.to, v.two.site_release);
    assert.deepEqual(plan.code, { changes: true, live: v.four.code_release, to: v.two.code_release });
    assert.deepEqual(
      plan.pages.map((page) => [page.id, page.change]),
      [['help', 'removed']],
    );
    assert.equal(plan.pages[0].shared, null, 'help is a page of its own');
    assert.equal(plan.pagesAfter, 2, 'home and questions stay live');
    const code = await admin().channels.rollbackChanges({ site: SITE_ID, to: v.three.site_release });
    assert.deepEqual([code.pages, code.code.changes], [[], true], 'only the code differs');
  });

  test('rollbackChanges `before`: the version before a release (an Undo); none before the first', async () => {
    const undo = await admin().channels.rollbackChanges({ site: SITE_ID, before: v.three.site_release });
    assert.equal(undo.to, v.two.site_release);
    const first = (await admin().channels.rollbackChanges({ site: SITE_ID, before: v.two.site_release })).to;
    const failure = await coreErrorOf(admin().channels.rollbackChanges({ site: SITE_ID, before: first }));
    assert.equal(failure.coreError.code, 'ROLLBACK_NO_EARLIER', 'version 1 is the first');
    const unknown = await coreErrorOf(admin().channels.rollbackChanges({ site: SITE_ID, to: SR0 }));
    assert.equal(unknown.coreError.code, 'ROLLBACK_TARGET_UNKNOWN');
  });

  test('sites.access: what each role may do, from the role table', async () => {
    const actions = async (role, live) => (await as(role, live).sites.access({ site: SITE_ID })).actions;
    const admins = await actions('admin');
    assert.deepEqual([admins['release.rollback'], admins['publish.live']], [true, true]);
    assert.deepEqual(
      [(await actions('developer', true))['release.rollback'], (await actions('developer', false))['release.rollback']],
      [true, false],
    );
    const author = await actions('author');
    assert.deepEqual([author['release.rollback'], author['publish.live']], [false, true]);
    const other = createCaller(runtime, { grant: asRole('other-org', 'admin') });
    assert.equal((await coreErrorOf(other.sites.access({ site: SITE_ID }))).coreError.code, 'FORBIDDEN');
  });

  test('channels.rollback: refused for a role that may not, and when live is not the expected version', async () => {
    const forbidden = as('author').channels.rollback({
      site: SITE_ID,
      to: v.two.site_release,
      expect: { live: v.four.site_release },
    });
    assert.equal((await coreErrorOf(forbidden)).coreError.code, 'ROLE_FORBIDS');
    const core = admin();
    const stale = await wait(
      core,
      await core.channels.rollback({ site: SITE_ID, to: v.two.site_release, expect: { live: v.three.site_release } }),
    );
    assert.deepEqual([stale.state, stale.error.code], ['failed', 'PUBLISH_SUPERSEDED']);
    assert.equal((await liveNow()).site_release, v.four.site_release, 'live unchanged');
  });

  test('channels.rollback: the content and the code of that version are live again, as a new version', async () => {
    const core = admin();
    const done = await wait(
      core,
      await core.channels.rollback({ site: SITE_ID, to: v.two.site_release, expect: { live: v.four.site_release } }),
    );
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
    const live = await liveNow();
    assert.notEqual(live.site_release, v.two.site_release, 'a new version');
    assert.equal(live.generation, v.four.generation + 1);
    assert.deepEqual([live.content_release, live.code_release], [v.two.content_release, v.two.code_release]);
    const history = new SiteHistory({
      site: SITE_ID,
      store: createS3Store(acc.config.store),
      lookup: stateDatabaseLookup(acc.config.dbPath),
    });
    const entry = await history.entry(live.site_release);
    assert.deepEqual(
      [entry.event, entry.rollbackTo, entry.requestedBy],
      ['rollback_full', v.two.site_release, 'account:acc_u1'],
    );
  });

  test('channels.unpublish: a role that may publish takes a page off live; a stale expectation changes nothing', async () => {
    const author = as('author');
    const before = await liveNow();
    const stale = await wait(
      author,
      await author.channels.unpublish({ site: SITE_ID, pages: ['questions'], expect: { live: v.four.site_release } }),
    );
    assert.deepEqual([stale.state, stale.error.code], ['failed', 'PUBLISH_SUPERSEDED']);
    const done = await wait(
      author,
      await author.channels.unpublish({ site: SITE_ID, pages: ['questions'], expect: { live: before.site_release } }),
    );
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
    const plan = await admin().channels.rollbackChanges({ site: SITE_ID, before: (await liveNow()).site_release });
    assert.deepEqual(
      plan.pages.map((page) => [page.id, page.change]),
      [['questions', 'returns']],
      'the Undo of it brings the page back',
    );
    assert.equal(
      (
        await coreErrorOf(
          as('developer').channels.unpublish({ site: SITE_ID, pages: ['home'], expect: { live: before.site_release } }),
        )
      ).coreError.code,
      'ROLE_FORBIDS',
    );
  });
});
