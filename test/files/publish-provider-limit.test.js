// The publish data provider stops reading at the release limit (src/files/publish-provider.ts): the pages being
// prepared cannot make it hold more data bytes than the release may list; equal bytes count once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { createPublishDataProvider } from '../../dist/files/publish-provider.js';
import { siteWith } from '../content/data-helpers.js';

const geo = (name) => JSON.stringify({ type: 'FeatureCollection', name, features: [] });

test('more data bytes than the release limit: PUBLISH_DATA_LIMIT before further reads', async () => {
  const dir = await siteWith({ 'a.geojson': geo('a'), 'same.geojson': geo('a'), 'b.geojson': geo('b') });
  try {
    const maxReleaseBytes = geo('a').length + 10;
    const settings = { allow: [], maxReleaseBytes };
    const provider = createPublishDataProvider({ contentRoot: path.join(dir, 'content'), settings });
    assert.equal((await provider.describe('a.geojson')).ok, true);
    assert.equal((await provider.describe('same.geojson')).ok, true, 'equal bytes count once');
    await assert.rejects(provider.describe('b.geojson'), (error) => {
      assert.equal(error.code, 'PUBLISH_DATA_LIMIT');
      assert.match(error.message, /take .* MB; this site allows .* MB\. .*raise "files\.maxReleaseBytes"/);
      return true;
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
