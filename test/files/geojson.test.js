// The GeoJSON handler (src/files/geojson.ts): RFC 7946 shape, WGS84 ranges, no `crs`, the 5 MB limit, the feature
// count; and a folder of real GeoJSON files when FOLIWAKE_GEOJSON_SAMPLES names one.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { checkGeoJson, geojsonHandler } from '../../dist/files/geojson.js';
import { GEOJSON_MAX_BYTES, handlerFor } from '../../dist/files/handlers.js';

const bytes = (value) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
const check = (value) => checkGeoJson(bytes(value), '"./data/troops.geojson"');
const point = (coordinates) => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates } });
const collection = (...features) => ({ type: 'FeatureCollection', features });

test('valid documents: a collection, a feature, a bare geometry, with their feature counts', () => {
  assert.deepEqual(check(collection(point([24, 54]), point([37.6, 55.7]))), { ok: true, features: 2 });
  assert.deepEqual(check(point([24, 54])), { ok: true, features: 1 });
  const line = {
    type: 'LineString',
    coordinates: [
      [24, 54],
      [25, 55],
    ],
  };
  assert.deepEqual(check(line), { ok: true, features: 1 });
  const polygon = {
    type: 'Polygon',
    coordinates: [
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 0],
      ],
    ],
  };
  const nested = { type: 'GeometryCollection', geometries: [line, polygon] };
  assert.deepEqual(check(collection({ type: 'Feature', properties: null, geometry: nested })), {
    ok: true,
    features: 1,
  });
  assert.deepEqual(check(collection({ type: 'Feature', properties: { a: 1 }, geometry: null })), {
    ok: true,
    features: 1,
  });
});

test('a latitude out of range names the feature and says the order of coordinates', () => {
  const features = Array.from({ length: 45 }, () => point([24, 54]));
  features[13] = point([24, 154]);
  const result = check(collection(...features));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTENT_DATA_INVALID');
  assert.equal(result.message, '"./data/troops.geojson" is not valid GeoJSON: feature 14 of 45 has a latitude of 154.');
  assert.equal(result.fix, 'Coordinates are longitude, latitude (WGS84).');
});

test('swapped or projected coordinates, a crs member, broken JSON and odd roots are refused', () => {
  assert.match(check(collection(point([3500000, 7000000]))).message, /has a latitude of 7000000/);
  assert.match(check(collection(point([200, 10]))).message, /has a longitude of 200/);
  assert.match(check({ ...collection(), crs: { type: 'name' } }).message, /the file has a "crs" member/);
  assert.match(check({ ...collection(), crs: {} }).fix, /WGS84 longitude\/latitude/);
  assert.match(check('{"type": "FeatureCollection", "features": [').message, /it is not valid JSON/);
  assert.match(check('[1, 2]').message, /the file is not a JSON object/);
  assert.match(check({ type: 'Topology' }).message, /unknown geometry type "Topology"/);
  assert.match(check({ type: 'FeatureCollection' }).message, /has no "features" list/);
  assert.match(check(collection({ type: 'Feature', properties: {} })).message, /feature 1 of 1 has no "geometry"/);
  assert.match(check(collection(point(['24', 54]))).message, /not \[longitude, latitude\]/);
  assert.match(check({ type: 'Point', coordinates: [[24, 54]] }).message, /not \[longitude, latitude\]/);
  assert.match(checkGeoJson(new Uint8Array([0xff, 0xfe, 0x00]), '"x"').message, /not UTF-8/);
  assert.match(checkGeoJson(bytes(`﻿${JSON.stringify(collection())}`), '"x"').message, /byte order mark/);
});

test('the handler: one extension, 5 MB, application/geo+json; only on a site with the data setting', () => {
  assert.deepEqual(geojsonHandler.extensions, ['.geojson']);
  assert.equal(geojsonHandler.maxBytes, GEOJSON_MAX_BYTES);
  assert.equal(GEOJSON_MAX_BYTES, 5 * 1024 * 1024);
  assert.equal(geojsonHandler.contentTypeOf('.geojson'), 'application/geo+json');
  assert.equal(handlerFor('.geojson', null), null);
  assert.equal(handlerFor('.geojson', { allow: [], maxReleaseBytes: 1 }), geojsonHandler);
  assert.equal(handlerFor('.csv', { allow: [], maxReleaseBytes: 1 }), null);
  assert.equal(handlerFor('.csv', { allow: ['.csv'], maxReleaseBytes: 1 })?.kind, 'generic');
  assert.equal(handlerFor('.html', { allow: ['.html'], maxReleaseBytes: 1 }), null);
});

const DEMO = process.env.FOLIWAKE_GEOJSON_SAMPLES ?? '';
const demoFiles = await readdir(DEMO || '.missing').then(
  (names) => names.filter((name) => name.endsWith('.geojson')),
  () => [],
);

const skip = demoFiles.length === 0 && 'FOLIWAKE_GEOJSON_SAMPLES names no folder of .geojson files';

test('real GeoJSON samples pass', { skip }, async () => {
  for (const name of demoFiles) {
    const result = checkGeoJson(await readFile(path.join(DEMO, name)), JSON.stringify(name));
    assert.equal(result.ok, true, `${name}: ${result.message}`);
    assert.ok(result.features > 0, name);
  }
});
