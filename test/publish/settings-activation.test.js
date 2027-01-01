import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setStoreIdentity } from '@foliwake/versioned-repository/store';
import { REDIRECT_PROBE } from '@foliwake/release-formats/redirects';
import { requiredSettingsReader, setSettingsLevelsForTest } from '@foliwake/release-formats/site-settings';
import { branchRefKey, branchLabel } from '../../dist/branches/index.js';
import { verifyCodeArtifact } from '../../dist/publish/code.js';
import { codeReleaseId, codeReleaseKey } from '../../dist/publish/records.js';
import { settingsDelivery } from '../../dist/sites/redirect-delivery.js';
import { nodeOrigin } from './delivery-origins.js';
import { cleanupAll, commitCode, dbIn, editFile, open, readJson } from './helpers.js';
import { done, inventory, listener, siteContext } from './settings-listener.js';

after(cleanupAll);

async function installation(t, level = 1) {
  t.after(setSettingsLevelsForTest(2, level));
  const hooks = {};
  const { cwd, store, publisher, branches, origin: live } = await siteContext(t, hooks);
  const preview = await listener(t, 'preview');
  inventory(t)({ live: [live.url], preview: [preview.url] });
  const settings = { settingsDelivery: settingsDelivery({ id: 'local', cache: {} }), purger: null };
  async function another(name) {
    const other = await open(cwd, store, { ...settings, dbPath: dbIn(cwd, name) });
    t.after(() => other.close());
    return other;
  }
  async function target(minReader = 2) {
    const restoreWriter = setSettingsLevelsForTest(2, minReader);
    try {
      const { codeRelease, sourceRevision } = done(await publisher.prepareCode());
      const record = await readJson(store, codeReleaseKey(codeRelease));
      assert.equal(record.site_settings.min_reader, minReader);
      assert.equal(codeReleaseId(record), codeRelease);
      return { codeRelease, sourceRevision };
    } finally {
      restoreWriter();
    }
  }
  return { cwd, publisher, store, live, preview, branches, hooks, settings, another, target };
}

function refusal(result, listener, state = 'failed') {
  assert.equal(result.state, state, JSON.stringify(result));
  assert.match(result.code, /^(CODE|BRANCH)_SETTINGS_UNSUPPORTED$/);
  assert.ok(result.message.includes(listener.url), result.message);
  assert.match(result.message, /reader level 2/);
  assert.match(result.message, listener.level === null ? /no valid answer/ : /reported level 1/);
  assert.match(result.message, /update/);
}

async function unchanged(site, channel, operation, key = `refs/${channel}.json`) {
  const before = await site.store.get(key);
  const count = site[channel].calls.length;
  refusal(await operation(), site[channel]);
  assert.equal(site[channel].calls.length, count + 1);
  assert.deepEqual(await site.store.get(key), before);
}

for (const level of [1, null]) {
  const description = level === null ? 'a missing header' : 'an old listener';

  test(`init refuses ${description}`, async (t) => {
    const site = await installation(t, 2);
    site.live.level = level;
    await unchanged(site, 'live', () => site.publisher.init());
  });

  test(`promotion, migration on both channels and branch selection refuse ${description}`, async (t) => {
    const site = await installation(t);
    const { publisher, target, branches, live, preview } = site;
    done(await publisher.init());
    done(await publisher.publish({ pages: ['home'] }));
    const code = await target();
    live.level = level;
    preview.level = level;
    await unchanged(site, 'live', () => publisher.promoteCode(code));
    await unchanged(site, 'preview', () => publisher.prepareMigration(code));
    const select = () => branches.select({ branch: 'feature', ...code });
    await unchanged(site, 'preview', select, branchRefKey(branchLabel('feature')));
    preview.level = 2;
    const migration = done(await publisher.prepareMigration(code));
    await unchanged(site, 'live', () => publisher.commitMigration({ preview: migration.siteRelease }));
    done(await select());
  });

  test(`preview, branch bootstrap and both rollbacks refuse ${description}`, async (t) => {
    const site = await installation(t, 2);
    const { publisher, target, branches, live, preview } = site;
    const first = done(await publisher.init());
    preview.level = level;
    await unchanged(site, 'preview', () => publisher.preview());
    await unchanged(site, 'preview', () => branches.bootstrap({ branch: 'main' }), branchRefKey(branchLabel('main')));
    done(await publisher.promoteCode(await target(1)));
    live.level = level;
    await unchanged(site, 'live', () => publisher.rollbackCode({ to: first.codeRelease }));
    await unchanged(site, 'live', () => publisher.rollback({ to: first.siteRelease }));
  });

  test(`promotion checks again on rebase against ${description}`, async (t) => {
    const site = await installation(t);
    const { publisher, target, store, live, hooks } = site;
    done(await publisher.init());
    const other = await site.another('content.sqlite');
    const code = await target();
    let winner;
    hooks.beforeCas = async () => {
      winner = done(await other.publish({ pages: ['home'] }));
      live.level = level;
    };
    refusal(await publisher.promoteCode(code), live);
    assert.equal(live.calls.length, 2);
    assert.equal((await readJson(store, 'refs/live.json')).site_release, winner.siteRelease);
  });

  test(`recovery refuses to resend to ${description}`, async (t) => {
    const site = await installation(t);
    const { publisher, target, store, live, hooks, settings, cwd } = site;
    const first = done(await publisher.init());
    const code = await target();
    const key = 'refs/live.json';
    hooks.beforeCas = () => {
      store.injectFault({ op: 'putIfMatch', key, when: 'before', kind: 'ambiguous' });
      store.injectFault({ op: 'get', key, when: 'before', kind: 'unavailable', times: 20 });
    };
    assert.equal((await publisher.promoteCode(code)).state, 'commit_unknown');
    store.clearFaults();
    live.level = level;
    const recovering = await open(cwd, store, settings);
    t.after(() => recovering.close());
    const { operations } = await recovering.recover();
    refusal(operations[0], live);
    assert.equal(live.calls.length, 2);
    const current = await readJson(store, key);
    assert.equal(current.site_release, first.siteRelease);
    assert.equal(current.generation, 1);
    assert.equal(current.fenced_by, operations[0].operationId);
  });

  test(`an ambiguous branch selection cannot resend to ${description}`, async (t) => {
    const site = await installation(t);
    const { publisher, target, store, preview, branches, hooks } = site;
    done(await publisher.init());
    const code = await target();
    const key = branchRefKey(branchLabel('feature'));
    hooks.beforeCas = () => {
      store.injectFault({ op: 'putCreateOnly', key, when: 'before', kind: 'ambiguous' });
      preview.level = level;
    };
    refusal(await branches.select({ branch: 'feature', ...code }), preview, 'commit_unknown');
    assert.equal(preview.calls.length, 2);
    assert.notEqual((await store.get(key)).status, 'ok');
  });
}

test('a compatible installation activates both channels and asks nothing again for unchanged code', async (t) => {
  const { publisher, target, branches, live, preview } = await installation(t);
  done(await publisher.init());
  const code = await target();
  done(await publisher.promoteCode(code));
  done(await publisher.preview());
  done(await branches.select({ branch: 'feature', ...code }));
  assert.equal(live.calls.length, 1);
  assert.equal(preview.calls.length, 2);

  live.level = null;
  preview.level = null;
  done(await publisher.publish({ pages: ['home'] }));
  done(await publisher.preview({ pages: ['home'] }));
  done(await branches.select({ branch: 'feature', ...code, sequence: 1 }));
  assert.equal(live.calls.length, 1);
  assert.equal(preview.calls.length, 2);
});

test('a missing installation check cannot approve a higher level', async (t) => {
  const { publisher, target, store, cwd } = await installation(t);
  done(await publisher.init());
  const code = await target();
  const standalone = await open(cwd, store);
  t.after(() => standalone.close());
  const failed = await standalone.promoteCode(code);
  assert.equal(failed.code, 'CODE_SETTINGS_UNSUPPORTED');
  assert.match(failed.message, /level 2.*No listener answered/);
});

test('a change to a different level 2 release still asks every listener', async (t) => {
  const { publisher, target, cwd, live } = await installation(t, 2);
  const first = done(await publisher.init());
  await editFile(cwd, 'styles/styles.css', (text) => text + '\n/* next */\n');
  commitCode(cwd);
  const code = await target();
  assert.notEqual(first.codeRelease, code.codeRelease);
  const reserve = await listener(t, 'live');
  reserve.level = 1;
  inventory(t)({ live: [live.url, reserve.url] });
  refusal(await publisher.promoteCode(code), reserve);
  assert.equal(live.calls.length, 2);
  assert.equal(reserve.calls.length, 1);
});

for (const level of [1, 2]) {
  test(`first preview recovery checks level ${level} before an identical resend`, async (t) => {
    const { publisher, preview, store, hooks, settings, cwd } = await installation(t, level);
    const initial = done(await publisher.init());
    const key = 'refs/preview.json';
    hooks.beforeCas = () => {
      store.injectFault({ op: 'putCreateOnly', key, when: 'before', kind: 'ambiguous' });
      store.injectFault({ op: 'get', key, when: 'before', kind: 'unavailable', times: 20 });
    };
    assert.equal((await publisher.preview()).state, 'commit_unknown');
    store.clearFaults();
    preview.level = null;
    const recovering = await open(cwd, store, settings);
    t.after(() => recovering.close());
    const mark = store.log.length;
    const { operations } = await recovering.recover();
    if (level === 1) {
      done(operations[0]);
      assert.equal(preview.calls.length, 0);
      const code = `code-releases/${initial.codeRelease}.json`;
      assert.ok(!store.log.slice(mark).some(([op, path]) => op === 'get' && path === code));
    } else {
      refusal(operations[0], preview, 'commit_unknown');
      assert.equal(preview.calls.length, 2);
      assert.notEqual((await store.get(key)).status, 'ok');
    }
  });
}

async function checkAdvertisedLevel(origin, level) {
  const nonce = String(level).repeat(32);
  const response = await origin.ask(REDIRECT_PROBE, { method: 'HEAD', headers: { 'x-foliwake-probe': nonce } });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('X-Foliwake-Settings'), `${level} local live ${nonce} origin`);
}

test('each origin advertises the same level it uses to serve pages', async (t) => {
  const { publisher, store } = await installation(t, 2);
  const { codeRelease } = done(await publisher.init());
  done(await publisher.publish({ pages: ['home'] }));
  const next = await nodeOrigin(t, store);
  await checkAdvertisedLevel(next, 2);
  const page = await next.ask('/');
  assert.equal(page.status, 200, next.logged.join('\n'));
  assert.ok(page.text.includes(codeRelease));

  t.after(setSettingsLevelsForTest(1, 1));
  const current = await nodeOrigin(t, store);
  await checkAdvertisedLevel(current, 1);
  assert.equal((await current.ask('/')).status, 503);
  assert.match(current.logged.join('\n'), /requires level 2.*supports level 1/);
});

test('a level 1 reader cannot reuse a level 2 artifact verified for the same store', async (t) => {
  const { publisher, store, target } = await installation(t);
  setStoreIdentity(store, 'settings-reader-isolation');
  done(await publisher.init());
  const { codeRelease } = await target();
  const mark = store.log.length;
  const verified = await verifyCodeArtifact(store, codeRelease);
  assert.equal(requiredSettingsReader(verified.record), 2);
  assert.equal(store.log.length, mark);
  t.after(setSettingsLevelsForTest(1, 1));
  await assert.rejects(verifyCodeArtifact(store, codeRelease), /requires level 2.*supports level 1/);
});
