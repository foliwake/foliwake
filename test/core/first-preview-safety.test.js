// What can go wrong around the release 1 a first preview makes: it stops halfway, other code of the site is
// prepared at the same time, or the storage and the state folder belong to another site.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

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

  /** A site whose first code could not be prepared: it has its bindings and no release. */
  async function createWithBadCode(site) {
    succeeded(await sites.create(site));
    await sites.workspace.write('site.yaml', 'version: 1\nauthoring: blocks-v9\n');
    await sites.workspace.commit('An invalid site.yaml');
    try {
      const refused = await sites.preview(site, { code: await sites.bundle() });
      assert.equal(refused.error.code, 'CODE_RELEASE_INVALID');
    } finally {
      await sites.workspace.git('reset', '--quiet', '--hard', otherCode.commit);
    }
  }

  /** A runtime whose previews are held once the engine answered: `answered` is its code, `goOn` lets the worker go. */
  function heldRuntime() {
    const answered = Promise.withResolvers();
    const goOn = Promise.withResolvers();
    const runContent = async (...args) => {
      const run = sites.runtime.runContent(...args);
      run.then(
        ({ result }) => answered.resolve(result.code),
        (error) => answered.resolve(error.code),
      );
      await Promise.allSettled([run, goOn.promise]);
      return run;
    };
    return { runtime: { ...sites.runtime, runContent }, answered: answered.promise, goOn: goOn.resolve };
  }

  /** What became of a preview without code whose worker is held after the engine answered with `code`. */
  async function previewHeldAt(site, code, finish) {
    const held = heldRuntime();
    try {
      const accepted = await sites.as(admin, held.runtime).channels.preview(request(site, { code: null }));
      assert.equal(await held.answered, code, 'what the engine answered');
      return await finish(accepted, held);
    } finally {
      held.goOn();
    }
  }
  const makeReleaseOne = async (site) => succeeded(await sites.preview(site, { code }));

  test('stopped after the publisher recorded the missing release: recovery says what the preview says', async () => {
    await createWithBadCode('unnamed');
    const { error } = await sites.preview('unnamed');
    assert.equal(error.code, 'SITE_NO_RELEASE');
    const stopped = ({ id }) => recover('unnamed', id);
    const recovered = await previewHeldAt('unnamed', 'PUBLISH_NOT_INITIALIZED', stopped);
    assert.equal(recovered.state, 'failed');
    assert.deepEqual(recovered.error, error);
  });

  test('release 1 made after the preview found none: recovery and the worker itself still say it', async () => {
    const recovering = ({ site, id }) => recover(site, id);
    const resuming = (accepted, held) => {
      held.goOn();
      return sites.wait(accepted);
    };
    for (const [site, ending] of Object.entries({ 'later-a': recovering, 'later-b': resuming })) {
      await createWithBadCode(site);
      const ended = await previewHeldAt(site, 'PUBLISH_NOT_INITIALIZED', async (accepted, held) => {
        await makeReleaseOne(site);
        return ending(accepted, held);
      });
      assert.deepEqual([ended.state, ended.error.code], ['failed', 'SITE_NO_RELEASE'], site);
    }
  });

  test('the same on a site without bindings, where the engine refuses before it records anything', async () => {
    succeeded(await sites.create('unbound'));
    const ended = await previewHeldAt('unbound', 'SITE_NOT_ADOPTED', async (accepted, held) => {
      await makeReleaseOne('unbound');
      held.goOn();
      return sites.wait(accepted);
    });
    assert.deepEqual([ended.state, ended.error.code], ['failed', 'SITE_NO_RELEASE']);
  });

  test('a worker that stops there leaves no record: recovery says only that nothing was changed', async () => {
    await sites.create('unbound-b');
    const ended = await previewHeldAt('unbound-b', 'SITE_NOT_ADOPTED', async ({ id }) => {
      await makeReleaseOne('unbound-b');
      return recover('unbound-b', id);
    });
    assert.deepEqual([ended.state, ended.error.code, ended.error.retryable], ['failed', 'NOT_STARTED', true]);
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
    const missing = { kind: 'preview', state: 'failed', error_code: 'PUBLISH_NOT_INITIALIZED', target: null };
    assert.equal(previewOutcome([missing], outcomeOf).error.code, 'SITE_NO_RELEASE');
    const built = { ...missing, target: { generation: 2 } };
    assert.equal(previewOutcome([built], outcomeOf), null, 'it was built on a release: something else is missing');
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

  /** A runtime whose publishers record the code they capture; `hold` stops the next capture until it is let go. */
  function watchedRuntime() {
    const captures = [];
    const opened = [];
    let gate = null;
    const openPublisher = async (site, options) => {
      opened.push(site);
      const publisher = await sites.runtime.openPublisher(site, options);
      for (const name of ['init', 'prepareCode']) {
        const real = publisher[name].bind(publisher);
        publisher[name] = async (asked) => {
          const held = gate;
          gate = null;
          held?.reached();
          await held?.letGo;
          const result = await real(asked);
          captures.push({ name, codeRelease: result.codeRelease, sourceRevision: result.sourceRevision });
          return result;
        };
      }
      return publisher;
    };
    function hold() {
      const held = {};
      held.atCapture = new Promise((resolve) => (held.reached = resolve));
      held.letGo = new Promise((resolve) => (held.release = resolve));
      gate = held;
      return held;
    }
    return { runtime: { ...sites.runtime, openPublisher }, captures, opened, hold };
  }

  const headOf = async (site) => {
    const { codeRoot } = await sites.runtime.siteSettings(site);
    const { stdout } = await promisify(execFile)('git', ['rev-parse', 'HEAD'], { cwd: codeRoot });
    return stdout.trim();
  };

  /** Runs `second` while the first one is held at its capture: it must wait for the checkout, then goes on. */
  async function assertWaits(site, watched, held, commit, second) {
    await held.atCapture;
    const opened = watched.opened.length;
    const accepted = await second();
    await until(async () => (await core.operations.get({ site, id: accepted.id })).state === 'running');
    await delay(500);
    assert.equal((await core.operations.get({ site, id: accepted.id })).state, 'running', 'it waits');
    assert.equal(watched.opened.length, opened, 'no publisher was opened for it');
    assert.equal(await headOf(site), commit, 'the checkout is still the one of the first');
    return accepted;
  }

  async function until(condition) {
    const deadline = Date.now() + 20_000;
    while (!(await condition())) {
      assert.ok(Date.now() < deadline, 'the condition was not reached');
      await delay(20);
    }
  }

  test('a code prepare waits for the checkout of a first preview, and captures what is in it then', async () => {
    succeeded(await sites.create('turns-a'));
    const watched = watchedRuntime();
    const caller = sites.as(admin, watched.runtime);
    const held = watched.hold();
    try {
      const first = await caller.channels.preview(request('turns-a'));
      const prepare = () => caller.code.prepare({ site: 'turns-a' });
      const second = await assertWaits('turns-a', watched, held, code.commit, prepare);
      held.release();
      succeeded(await sites.wait(first));
      const prepared = succeeded(await sites.wait(second));
      const { live } = await core.sites.status({ site: 'turns-a' });
      assert.equal(live.generation, 1, 'one release 1');
      const captured = { codeRelease: live.code_release, sourceRevision: `git:${code.commit}` };
      assert.deepEqual(watched.captures, [
        { name: 'init', ...captured },
        { name: 'prepareCode', ...captured },
      ]);
      assert.equal(prepared.result.codeRelease, live.code_release);
    } finally {
      held.release();
    }
  });

  test('a preview with other code waits for a code prepare, and is compiled with its own commit', async () => {
    succeeded(await sites.create('turns-b'));
    const before = succeeded(await sites.preview('turns-b', { code })).result.siteRelease;
    const watched = watchedRuntime();
    const caller = sites.as(admin, watched.runtime);
    const held = watched.hold();
    try {
      const first = await caller.code.prepare({ site: 'turns-b' });
      const other = request('turns-b', { code: otherCode, expect: { preview: before } });
      const second = await assertWaits('turns-b', watched, held, code.commit, () => caller.channels.preview(other));
      held.release();
      succeeded(await sites.wait(first));
      succeeded(await sites.wait(second));
      const revisions = watched.captures.map(({ sourceRevision }) => sourceRevision);
      assert.deepEqual(revisions, [`git:${code.commit}`, `git:${otherCode.commit}`]);
      const status = await core.sites.status({ site: 'turns-b' });
      assert.equal(status.live.code_release, watched.captures[0].codeRelease, 'live code is unchanged');
      assert.notEqual(watched.captures[1].codeRelease, status.live.code_release);
      const record = `preview/site-releases/${status.preview.site_release}.json`;
      const { body } = await (await sites.storeOf('turns-b')).get(record);
      assert.equal(JSON.parse(body.toString('utf8')).prepared_for_code, watched.captures[1].codeRelease);
    } finally {
      held.release();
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
