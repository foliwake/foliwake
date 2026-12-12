// The publish data provider (src/files/publish-provider.ts) reads each stored file once and shares equal bytes:
// a companion that many data files name, or two files with the same bytes, are held in memory once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { createPublishDataProvider } from '../../dist/files/publish-provider.js';
import { siteWith } from '../content/data-helpers.js';

const GEO = { type: 'FeatureCollection', features: [] };
const record = (file) => ({ schema: 'data-companions/1', companions: [{ file, kind: 'shapefile-zip' }] });

test('a companion two data files name, and equal bytes under two names, share one buffer', async () => {
  const dir = await siteWith({
    'data/a.geojson': GEO,
    'data/b.geojson': { ...GEO, name: 'b' },
    'data/a.geojson.companions.json': record('shared.shp.zip'),
    'data/b.geojson.companions.json': record('shared.shp.zip'),
    'data/shared.shp.zip': 'PK-shared',
    'data/copy.geojson': GEO,
  });
  try {
    const settings = { allow: [], maxReleaseBytes: 1e9 };
    const provider = createPublishDataProvider({ contentRoot: path.join(dir, 'content'), settings });
    await Promise.all(['data/a.geojson', 'data/b.geojson', 'data/copy.geojson'].map((p) => provider.describe(p)));
    const a = provider.stored('data/a.geojson');
    const b = provider.stored('data/b.geojson');
    const shared = 'data/shared.shp.zip';
    assert.equal(a.companions.get(shared).bytes, b.companions.get(shared).bytes, 'one companion buffer');
    assert.equal(provider.stored('data/copy.geojson').file.bytes, a.file.bytes, 'equal bytes, one buffer');
    assert.notEqual(b.file.bytes, a.file.bytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
