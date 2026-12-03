// The dashboard API carries the code a branch host showed (`expect.code`) to the publisher, so a
// publication reviewed on other code is refused here as it is from the CLI. Through the HTTP
// endpoint of a real `foliwake admin` process, the real engine and the local SeaweedFS store.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { runCommand } from '../../dist/cli/commands.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { createS3Store } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { signIn, startAdmin } from './helpers.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;

const OTHER_CODE = `cd_${'b'.repeat(64)}`;

async function quietInit(config) {
  const log = console.log;
  console.log = () => {};
  try {
    return await codePrepareThroughCore({ configFile: config, site: 'a' }).then((r) => r.code);
  } finally {
    console.log = log;
  }
}

describe('POST /api/sites/:site/publish with expect.code (SeaweedFS)', { skip }, () => {
  let project;
  let admin;
  let client;

  async function liveRefBytes() {
    const stored = await createS3Store(project.site('a').store).get('refs/live.json');
    return stored.body.toString('utf8');
  }

  async function liveCode() {
    const store = createS3Store(project.site('a').store);
    const ref = JSON.parse(await liveRefBytes());
    const stored = await store.get(`site-releases/${ref.site_release}.json`);
    return JSON.parse(stored.body.toString('utf8')).code_release;
  }

  async function waitForJob(id) {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const got = await client.get(`/api/sites/a/operations/${id}`);
      assert.equal(got.status, 200, got.text);
      if (got.json.state !== 'running') return got.json;
      if (Date.now() > deadline) throw new Error(`job ${id} still running: ${got.text}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async function runJob(route, body) {
    const started = await client.post(`/api/sites/a${route}`, body);
    assert.equal(started.status, 202, started.text);
    return waitForJob(started.json.job.id);
  }

  async function reviewedPreview() {
    const preview = await runJob('/preview', { pages: null });
    assert.equal(preview.state, 'succeeded', JSON.stringify(preview));
    const release = (await client.get('/api/sites/a/release')).json;
    const help = release.pages.find((page) => page.path === '/help');
    return { pages: [help.pageId], expect: release.expect };
  }

  before(async () => {
    project = await makeProject({ ids: ['a'] });
    assert.equal(await quietInit(project.file), 0);
    admin = await startAdmin(project.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: '20' } });
    client = await signIn(admin);
  });

  after(async () => {
    await admin?.stop();
    if (!project) return;
    await deleteTestBucket(project.site('a').store).catch(() => {});
    await project.cleanup();
  });

  test('an ordinary preview with other code named is refused, naming both codes; live is not written', async () => {
    const { pages, expect } = await reviewedPreview();
    const before = await liveRefBytes();
    const refused = await runJob('/publish', { pages, expect: { ...expect, code: OTHER_CODE } });
    assert.equal(refused.state, 'failed', JSON.stringify(refused));
    assert.equal(refused.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.ok(refused.message.includes(OTHER_CODE), refused.message);
    assert.ok(refused.message.includes(await liveCode()), refused.message);
    assert.equal(await liveRefBytes(), before);
  });

  test('a malformed expect.code is a 400 and starts nothing', async () => {
    const { pages, expect } = await reviewedPreview();
    const before = await liveRefBytes();
    const malformed = ['nonsense', '', 42, null, true, {}, [], expect.preview, 'cd_short', `cd_${'B'.repeat(64)}`];
    for (const code of malformed) {
      const response = await client.post('/api/sites/a/publish', { pages, expect: { ...expect, code } });
      assert.equal(response.status, 400, `${JSON.stringify(code)}: ${response.text}`);
      assert.equal(response.json.error.code, 'BAD_REQUEST', response.text);
      assert.match(response.json.error.message, /expect\.code/);
    }
    assert.equal(await liveRefBytes(), before);
  });

  test('expect.code naming the live code publishes the pair', async () => {
    const { pages, expect } = await reviewedPreview();
    const code = await liveCode();
    const published = await runJob('/publish', { pages, expect: { ...expect, code } });
    assert.equal(published.state, 'succeeded', JSON.stringify(published));
    assert.equal(await liveCode(), code);
  });
});
