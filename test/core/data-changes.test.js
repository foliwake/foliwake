// `page changes` on a site with data files (src/core/content/changes.ts): a published page whose data file,
// companion record and companion are untouched is unchanged; an edit of only the data file or only the record is
// a change; a missing data file makes the page invalid, and repairing it makes it unchanged again.
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { comparePages } from '../../dist/core/content/changes.js';
import { cleanupAll, setup } from '../publish/helpers.js';

after(cleanupAll);

const DATA = { allow: [], maxReleaseBytes: 50 * 1024 * 1024 };
const TROOPS = {
  type: 'FeatureCollection',
  features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [24, 54.9] } }],
};
const RECORD = { schema: 'data-companions/1', companions: [{ file: 'troops.shp.zip', kind: 'shapefile-zip' }] };
const MAP = '---\nid: map\npath: /map\ntitle: Map\n---\n\n# Map\n\n[Army](./data/troops.geojson)\n';

async function writeData(ws, file, text) {
  await mkdir(path.join(ws, 'content', 'data'), { recursive: true });
  await writeFile(path.join(ws, 'content', 'data', file), text);
}

async function stateOfMap(ws, store) {
  const { rows } = await comparePages({ cwd: ws, contentRoot: path.join(ws, 'content'), store, data: DATA });
  return rows.find((row) => row.id === 'map' || row.file === 'content/map.md').state;
}

test('page changes sees data-only and record-only edits, a missing data file and its repair', async () => {
  const { ws, store, publisher } = await setup({ data: DATA });
  try {
    await writeFile(path.join(ws, 'content', 'map.md'), MAP);
    await writeData(ws, 'troops.geojson', JSON.stringify(TROOPS));
    await writeData(ws, 'troops.geojson.companions.json', JSON.stringify(RECORD));
    await writeData(ws, 'troops.shp.zip', 'PK');
    assert.equal((await publisher.publish({ pages: ['map'], requestedBy: 'test' })).state, 'committed');
    assert.equal(await stateOfMap(ws, store), 'unchanged', 'untouched data after publication is no change');

    await writeData(ws, 'troops.geojson', `${JSON.stringify(TROOPS)}\n`);
    assert.equal(await stateOfMap(ws, store), 'changed', 'a data-only edit');
    await writeData(ws, 'troops.geojson', JSON.stringify(TROOPS));
    assert.equal(await stateOfMap(ws, store), 'unchanged');

    await writeData(ws, 'troops.geojson.companions.json', `${JSON.stringify(RECORD)}\n`);
    assert.equal(await stateOfMap(ws, store), 'changed', 'a record-only edit');
    await writeData(ws, 'troops.geojson.companions.json', JSON.stringify(RECORD));

    await rm(path.join(ws, 'content', 'data', 'troops.geojson'));
    assert.equal(await stateOfMap(ws, store), 'invalid', 'a missing data file');
    await writeData(ws, 'troops.geojson', JSON.stringify(TROOPS));
    assert.equal(await stateOfMap(ws, store), 'unchanged', 'the repaired file');
  } finally {
    publisher.close();
  }
});
