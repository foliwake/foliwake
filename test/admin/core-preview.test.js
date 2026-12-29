// Previews of the dashboard's process through core (`channels.preview` over /api/rpc), against a REAL `foliwake
// admin` and a real site: they take the place of the preview the caller saw and of no other one, a stopping server
// waits for them, and nothing is published this way.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { movedSite, useFixturePlugins } from '../sources/source-removal-site.js';
import { signIn, startAdmin } from './helpers.js';

const data = (response) => {
  assert.equal(response.status, 200, response.text);
  return response.json.result.data;
};

async function served(t) {
  const site = await movedSite(t);
  const admin = await startAdmin(site.file);
  let isStopped = false;
  const stop = async () => {
    if (!isStopped) await admin.stop();
    isStopped = true;
  };
  t.after(stop);
  const owner = await signIn(admin);
  const preview = (expected) =>
    owner.post('/api/rpc/channels.preview', { site: 'a', pages: null, expect: { preview: expected } });
  const ended = (id) =>
    site.core((core) => core.operations.wait({ site: 'a', id, until: 'commit', timeoutMs: 60_000 }));
  return { site, owner, preview, ended, stop };
}

describe('previews through core in the dashboard', { timeout: 300_000 }, () => {
  useFixturePlugins();

  test('one in place of the preview the caller saw is made; a stale one replaces nothing', async (t) => {
    const { site, preview, ended } = await served(t);
    const seen = await site.previewNow();
    await site.remove('drive', (await site.plan('drive')).expect);
    const made = await ended(data(await preview(seen)).id);
    assert.equal(made.state, 'succeeded', JSON.stringify(made.error));
    assert.equal(await site.previewNow(), made.result.siteRelease);
    const stale = await ended(data(await preview(seen)).id);
    assert.deepEqual([stale.state, stale.error.code], ['failed', 'PREVIEW_CHANGED']);
    assert.equal(await site.previewNow(), made.result.siteRelease, 'the newer preview stays');
  });

  test('a stopping server waits for the preview it accepted', async (t) => {
    const { site, preview, stop } = await served(t);
    await site.remove('drive', (await site.plan('drive')).expect);
    const { id } = data(await preview(await site.previewNow()));
    await stop();
    const operation = await site.core((core) => core.operations.get({ site: 'a', id }));
    assert.equal(operation.state, 'succeeded', JSON.stringify(operation.error));
  });

  test('a publication through core stays refused', async (t) => {
    const { site, owner } = await served(t);
    const live = await site.liveNow();
    const input = { site: 'a', pages: site.idsOf('git'), expect: { preview: await site.previewNow() } };
    const refused = await owner.post('/api/rpc/channels.publish', input);
    assert.equal(refused.json.error.data.coreError.code, 'PUBLISH_UNAVAILABLE');
    assert.equal(await site.liveNow(), live);
  });
});
