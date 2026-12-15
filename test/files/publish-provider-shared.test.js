// The publish data provider (src/files/publish-provider.ts) hashes each stored file once and shares equal bytes:
// a companion that many data files name, or two files with the same bytes, are uploaded from one pinned file. It
// holds no file's bytes: only their path, size and SHA-256.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { createPublishDataProvider } from '../../dist/files/publish-provider.js';
import { siteWith } from '../content/data-helpers.js';

const GEO = { type: 'FeatureCollection', features: [] };
const record = (file) => ({ schema: 'data-companions/1', companions: [{ file, kind: 'shapefile-zip' }] });

test('a companion two data files name, and equal bytes under two names, share one pinned file', async () => {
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
    assert.equal(a.companions.get(shared).path, b.companions.get(shared).path, 'one companion file');
    assert.equal(provider.stored('data/copy.geojson').file.path, a.file.path, 'equal bytes, one file');
    assert.equal(provider.stored('data/copy.geojson').file.sha256, a.file.sha256);
    assert.notEqual(b.file.path, a.file.path);
    const geo = Buffer.from(JSON.stringify(GEO));
    assert.deepEqual(Object.keys(a.file).sort(), ['ext', 'path', 'sha256', 'size'], 'no bytes are held');
    assert.equal(a.file.size, geo.byteLength);
    assert.equal(
      a.file.sha256,
      createHash('sha256')
        .update(await readFile(a.file.path))
        .digest('hex'),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
