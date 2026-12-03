// The admin's "New code" panel API (code rollout through preview): new code waits in
// preview with every page rebuilt, Release makes that pair live with `expect`, Roll back goes one
// step back. Through a real `foliwake admin` process, the real engine and the local SeaweedFS store.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { runCommand } from '../../dist/cli/commands.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { createS3Store } from '../../dist/store/index.js';
import { commitCode } from '../publish/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { CLI, signIn, startAdmin } from './helpers.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;

async function quiet(name, options, args = []) {
  const log = console.log;
  console.log = () => {};
  try {
    return await runCommand({ name, args, options });
  } finally {
    console.log = log;
  }
}

describe('admin: new code, Release and Roll back (SeaweedFS)', { skip }, () => {
  let project;
  let admin;
  let client;
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, '--config', project.file, '--site', 'a', '--json'], { encoding: 'utf8', env: { ...process.env, FOLIWAKE_SETTLE_DELAY_MS: '20' } }));

  async function settled() {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const view = (await client.get('/api/sites/a/code-rollout')).json;
      if (!view.run || view.run.finishedAt) return view;
      if (Date.now() > deadline) throw new Error(`still running: ${JSON.stringify(view.run)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  before(async () => {
    project = await makeProject({ ids: ['a'] });
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: 'a' })).code, 0);
    assert.equal(await quiet('publish', { config: project.file, site: 'a', json: true }, ['help']), 0);
    admin = await startAdmin(project.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: '20' } });
    client = await signIn(admin);
  });

  after(async () => {
    await admin?.stop();
    if (!project) return;
    await deleteTestBucket(project.site('a').store).catch(() => {});
    await project.cleanup();
  });

  test('nothing waits while the preview runs live code', async () => {
    const view = (await client.get('/api/sites/a/code-rollout')).json;
    assert.equal(view.pending, null);
    assert.ok(view.live.siteRelease);
  });

  test('new code waits in preview with its commit and what it changes; Release needs the reviewed pair', async () => {
    const codeRoot = project.site('a').codeRoot;
    execFileSync('sh', ['-c', 'printf "\\n/* new design */\\n" >> "$1"', 'sh', path.join(codeRoot, 'styles', 'styles.css')]);
    const sha = commitCode(codeRoot, 'new design');
    const code = cli('code', 'prepare').result.codeRelease;
    const prepared = cli('migration', 'prepare', code);
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));

    const view = (await client.get('/api/sites/a/code-rollout')).json;
    assert.equal(view.pending.codeRelease, code);
    assert.equal(view.pending.sourceRevision, `git:${sha}`);
    assert.equal(view.pending.previewRelease, prepared.siteRelease);
    assert.ok(view.pages.total > 0);
    assert.deepEqual(view.pages.changedSinceLive, []);

    // The pages view while new code waits: pages differ from live by their text, not by the code, and
    // a publication is not blocked (it builds the pages on live code; the confirmation warns).
    const release = (await client.get('/api/sites/a/release')).json;
    assert.equal(release.preview.pendingCode, code);
    assert.equal(release.preview.codeCurrent, false);
    assert.ok(!release.blocked.some((reason) => reason.code === 'CODE_CHANGED'), JSON.stringify(release.blocked));
    assert.ok(release.pages.filter((p) => p.livePath !== null).every((p) => p.state === 'same'), JSON.stringify(release.pages.map((p) => [p.pageId, p.state])));
    assert.equal(view.mode, 'auto');

    // The summary is bound to the releases it was read from.
    assert.equal(view.pages.previewRelease, prepared.siteRelease);
    assert.equal(view.pages.liveRelease, view.live.siteRelease);
    const live = view.pages.liveRelease;
    for (const expect of [{ preview: prepared.siteRelease }, { preview: prepared.siteRelease, code }]) {
      const malformed = await client.post('/api/sites/a/code-rollout/release', { expect });
      assert.equal(malformed.status, 400, malformed.text);
    }
    const otherLive = await client.post('/api/sites/a/code-rollout/release', { expect: { preview: prepared.siteRelease, code, live: `sr_${'0'.repeat(32)}` } });
    assert.equal(otherLive.status, 409, otherLive.text);
    assert.equal(otherLive.json.error.code, 'REVIEW_CHANGED');
    const other = await client.post('/api/sites/a/code-rollout/release', { expect: { preview: prepared.siteRelease, code: `cd_${'0'.repeat(64)}`, live } });
    assert.equal(other.status, 202, other.text);
    const refused = await settled();
    assert.equal(refused.run.error.code, 'PUBLISH_CODE_CHANGED');
    assert.equal(refused.live.codeRelease === code, false, 'live unchanged');

    // A preview prepared again meanwhile: the summary the owner saw no longer applies.
    const again = cli('migration', 'prepare', code);
    const staleReview = await client.post('/api/sites/a/code-rollout/release', { expect: { preview: prepared.siteRelease, code, live } });
    assert.equal(staleReview.status, 409, staleReview.text);
    assert.equal(staleReview.json.error.code, 'REVIEW_CHANGED');

    const before = refused.live.siteRelease;
    const started = await client.post('/api/sites/a/code-rollout/release', { expect: { preview: again.siteRelease, code, live } });
    assert.equal(started.status, 202, started.text);
    const released = await settled();
    assert.equal(released.run.result.state, 'done', JSON.stringify(released.run));
    assert.equal(released.live.codeRelease, code);
    assert.equal(released.pending, null);
    assert.equal(released.rollbackTo, before);

    const stale = await client.post('/api/sites/a/code-rollout/rollback', { to: before, expect: { live: before } });
    assert.equal(stale.status, 202, stale.text);
    assert.equal((await settled()).run.result.code, 'PUBLISH_SUPERSEDED', 'live moved on since');
    const back = await client.post('/api/sites/a/code-rollout/rollback', { to: before, expect: { live: released.live.siteRelease } });
    assert.equal(back.status, 202, back.text);
    const rolled = await settled();
    assert.equal(rolled.run.result.state, 'done', JSON.stringify(rolled.run));
    assert.notEqual(rolled.live.codeRelease, code);
    // Live is now a rollback: no implicit step back (it would roll forward).
    assert.equal(rolled.liveIsRollback, true);
    assert.equal(rolled.rollbackTo, null);
  });

  test('Release is refused when what it changes cannot be read; live is unchanged', async () => {
    const code = cli('code', 'prepare').result.codeRelease;
    const prepared = cli('migration', 'prepare', code);
    const view = (await client.get('/api/sites/a/code-rollout')).json;
    const live = view.live.siteRelease;
    // The preview reference now names a release that does not exist: nothing about it can be read.
    const store = createS3Store(project.site('a').store);
    const ref = await store.get('refs/preview.json');
    const broken = { ...JSON.parse(ref.body.toString('utf8')), site_release: `sr_${'e'.repeat(32)}` };
    assert.equal((await store.putIfMatch('refs/preview.json', Buffer.from(JSON.stringify(broken)), ref.token, 'application/json')).status, 'ok');
    const refused = await client.post('/api/sites/a/code-rollout/release', { expect: { preview: prepared.siteRelease, code, live } });
    assert.equal(refused.status, 409, refused.text);
    assert.equal(refused.json.error.code, 'SUMMARY_UNAVAILABLE');
    const after = await store.get('refs/live.json');
    assert.equal(JSON.parse(after.body.toString('utf8')).site_release, live, 'live unchanged');
  });
});
