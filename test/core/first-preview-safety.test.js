// What can go wrong around the release 1 a first preview makes: it stops halfway, other code of the site is
// prepared at the same time, or the storage and the state folder belong to another site.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { previewOutcome } from '../../dist/core/operations/release-one.js';
import { openDatabase } from '../../dist/publish/db.js';
import { codelessSites, succeeded } from './first-preview-site.js';
import { asRole } from './helpers.js';

const admin = asRole('acme', 'admin');

describe('release 1 of a first preview', { timeout: 180_000 }, () => {
  let sites;
  let core;
  let code;
  let otherCode;
  before(async () => {
    sites = await codelessSites();
    ({ core, code } = sites);
    await sites.workspace.write('styles/styles.css', 'body { color: teal; }\n');
    await sites.workspace.commit('Other styles');
    otherCode = await sites.bundle();
  });
  after(() => sites?.close());

  const request = (site, options = {}) => ({ site, pages: null, expect: { preview: null }, code, ...options });

  /** Makes the row of an operation look like one of a process that is gone, and runs recovery. */
  async function recover(site, id) {
    const { dbPath } = await sites.runtime.siteSettings(site);
    const db = openDatabase(dbPath);
    try {
      const gone = "UPDATE core_operations SET lease_until = 0, owner_host = 'elsewhere' WHERE id = ?";
      db.raw.prepare(gone).run(id);
    } finally {
      db.close();
    }
    await core.operations.recover({ site, waitMs: null });
    return core.operations.get({ site, id });
  }

  function assertReleaseOneIsSaid(operation) {
    assert.equal(operation.state, 'failed', JSON.stringify(operation));
    assert.match(operation.error.message, /release 1 of the site/i);
    assert.doesNotMatch(operation.error.message, /before it changed anything|nothing was changed/i);
  }

  test('stopped between release 1 and the preview: recovery says what is live, and a new preview goes on', async () => {
    succeeded(await sites.create('halfway'));
    let goOn;
    let reached;
    const stopped = new Promise((resolve) => (goOn = resolve));
    const atPreview = new Promise((resolve) => (reached = resolve));
    const runContent = async (...args) => {
      reached();
      await stopped;
      return sites.runtime.runContent(...args);
    };
    const caller = sites.as(admin, { ...sites.runtime, runContent });
    try {
      const { id } = await caller.channels.preview(request('halfway'));
      await atPreview;
      assert.equal(await sites.hasLive('halfway'), true);
      const recovered = await recover('halfway', id);
      assertReleaseOneIsSaid(recovered);
      assert.equal(recovered.error.code, 'PREVIEW_INTERRUPTED');
      assert.equal(recovered.error.retryable, true);
      succeeded(await sites.preview('halfway', { code }));
      assert.equal((await core.sites.status({ site: 'halfway' })).live.generation, 1);
    } finally {
      goOn();
    }
  });

  /** A runtime whose publisher answers release 1 with `answer`, after the real one ran when `real`. */
  function runtimeAnswering(answer, { real }) {
    const openPublisher = async (site, options) => {
      const publisher = await sites.runtime.openPublisher(site, options);
      const init = publisher.init.bind(publisher);
      publisher.init = async (asked) => ({ operationId: 'op_test', ...(real ? await init(asked) : {}), ...answer });
      return publisher;
    };
    return { ...sites.runtime, openPublisher };
  }

  test('recovery of a preview that started after its release 1: its own record decides, and live is named', () => {
    const error = { code: 'PUBLISH_INTERRUPTED', category: 'refused', retryable: false, message: 'It stopped.' };
    const outcomes = { code_release: { state: 'succeeded' }, preview: { state: 'failed', error } };
    const outcomeOf = ({ kind }) => outcomes[kind];
    const [releaseOne, preview] = [{ kind: 'code_release' }, { kind: 'preview' }];
    const failed = previewOutcome([releaseOne, preview], outcomeOf);
    assert.equal(failed.error.code, 'PUBLISH_INTERRUPTED');
    assert.match(failed.error.message, /^It stopped\. Release 1 of the site was made/);
    outcomes.preview = { state: 'succeeded' };
    assert.deepEqual(previewOutcome([releaseOne, preview], outcomeOf), { state: 'succeeded' });
    assert.equal(previewOutcome([preview], outcomeOf), null, 'an ordinary preview is judged as ever');
  });

  test('a commit of release 1 that is not known: the operation is unknown until recovery reads the store', async () => {
    succeeded(await sites.create('unsure'));
    const runtime = runtimeAnswering({ state: 'commit_unknown' }, { real: true });
    const unsure = await sites.preview('unsure', { code }, sites.as(admin, runtime));
    assert.equal(unsure.state, 'unknown');
    assert.equal(unsure.error.code, 'COMMIT_UNKNOWN');
    assertReleaseOneIsSaid(await recover('unsure', unsure.id));
  });

  test('the engine error of release 1 keeps its category', async () => {
    succeeded(await sites.create('category'));
    for (const [name, category] of [
      ['PUBLISH_ALREADY_INITIALIZED', 'conflict'],
      ['STATE_LOCKED', 'busy'],
      ['CODE_INPUTS_DIRTY', 'refused'],
    ]) {
      const runtime = runtimeAnswering({ state: 'failed', code: name, message: 'A reason.' }, { real: false });
      const { state, error } = await sites.preview('category', { code }, sites.as(admin, runtime));
      assert.deepEqual([state, error.code, error.category], ['failed', name, category]);
      assert.equal(error.message, 'The pushed code could not be prepared: A reason.');
    }
    assert.equal(await sites.hasLive('category'), false);
  });

  test('a preview that fails after its release 1 says that live changed', async () => {
    succeeded(await sites.wait(await core.sites.create({ site: 'nopages', expect: { absent: true } })));
    const failed = await sites.preview('nopages', { code });
    assertReleaseOneIsSaid(failed);
    assert.equal(failed.error.code, 'SOURCE_NOT_SYNCED');
    assert.equal(await sites.hasLive('nopages'), true);
  });

  test('two previews with different code and a code prepare at once make one release 1', async () => {
    for (const site of ['race-a', 'race-b']) {
      succeeded(await sites.create(site));
      const accepted = [
        await core.channels.preview(request(site)),
        await core.channels.preview(request(site, { code: otherCode })),
        await core.code.prepare({ site }),
      ];
      const [first, second, prepared] = await Promise.all(accepted.map(sites.wait));
      for (const { state, error } of [first, second]) {
        if (state !== 'succeeded') assert.deepEqual([error.code, error.category], ['PREVIEW_CHANGED', 'conflict']);
      }
      assert.ok(
        [first, second].some(({ state }) => state === 'succeeded'),
        JSON.stringify([first, second]),
      );
      const early = 'CODE_ROOT_NOT_GIT'; // it came before any preview brought a checkout
      assert.ok(prepared.state === 'succeeded' || prepared.error.code === early, JSON.stringify(prepared.error));
      const { live } = await core.sites.status({ site });
      assert.equal(live.generation, 1, 'one release 1');
    }
  });

  async function assertRefusedUntouched(site, errorCode) {
    const { codeRoot } = await sites.runtime.siteSettings(site);
    for (const brought of [code, null]) {
      const refused = await sites.preview(site, { code: brought });
      assert.equal(refused.state, 'failed');
      assert.equal(refused.error.code, errorCode, JSON.stringify(refused.error));
      assert.equal(refused.error.category, 'conflict');
    }
    assert.equal(await sites.hasLive(site), false);
    assert.deepEqual(await readdir(codeRoot).catch(() => []), [], 'the checkout was not touched');
  }
  const bindingOf = (schema, site) =>
    JSON.stringify({ schema, site, storage_target: 'elsewhere', created_at: '2026-01-01T00:00:00Z', adopted: false });

  test('storage bound to another site is said as that, and the checkout stays', async () => {
    succeeded(await sites.create('foreign'));
    const store = await sites.storeOf('foreign');
    const record = Buffer.from(bindingOf('site-binding/1', 'stranger'));
    assert.equal((await store.putCreateOnly('site.json', record, 'application/json')).status, 'created');
    await assertRefusedUntouched('foreign', 'SITE_BINDING_CONFLICT');
  });

  test('a state folder of another site is said as that, and the checkout stays', async () => {
    succeeded(await sites.create('statefol'));
    const { stateDir } = await sites.runtime.siteSettings('statefol');
    const file = path.join(stateDir, 'site-binding.json');
    await mkdir(stateDir, { recursive: true });
    await writeFile(file, bindingOf('site-state-binding/1', 'stranger'));
    try {
      await assertRefusedUntouched('statefol', 'SITE_STATE_CONFLICT');
    } finally {
      await rm(file, { force: true });
    }
  });
});
