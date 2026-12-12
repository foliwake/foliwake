// Data files in `foliwake dev` (src/server/dev-data.ts): /media/<path> of a data file with its content type; an
// invalid, hidden or unregistered one is a 404; a site without the setting has no such route.
import '../isolate-ledger.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { createDevServer } from '../../dist/server/server.js';
import { DATA, TROOPS, pageText, siteWith } from '../content/data-helpers.js';

let dir;
const servers = [];

before(async () => {
  dir = await siteWith({
    'p.md': pageText('[Army](./data/troops.geojson)'),
    'data/troops.geojson': TROOPS,
    'data/bad.geojson': { type: 'Point', coordinates: [24, 154] },
    'data/t.csv': 'a,b\n',
    'data/.hidden.geojson': TROOPS,
    'audio/a.mp3': new Uint8Array([0x49, 0x44, 0x33, 4, 0]),
  });
});

after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await rm(dir, { recursive: true, force: true });
});

async function start(data) {
  const server = createDevServer({ cwd: dir, contentRoot: path.join(dir, 'content'), data, log: () => {} });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return (pathname) => fetch(`${origin}${pathname}`);
}

test('the page links /media/data/troops.geojson, which is served as application/geo+json', async () => {
  const get = await start(DATA);
  const page = await (await get('/p')).text();
  assert.match(
    page,
    /<a href="\/media\/data\/troops\.geojson" type="application\/geo\+json" data-file="geojson">Army<\/a>/,
  );
  const response = await get('/media/data/troops.geojson');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/geo+json');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(await response.json(), TROOPS);
  const audio = await get('/media/audio/a.mp3');
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get('content-type'), 'audio/mpeg');
});

test('invalid, hidden, missing and unregistered data files are 404', async () => {
  const get = await start(DATA);
  for (const pathname of [
    '/media/data/bad.geojson',
    '/media/data/.hidden.geojson',
    '/media/data/none.geojson',
    '/media/data/t.csv',
  ]) {
    assert.equal((await get(pathname)).status, 404, pathname);
  }
});

test('without the data setting a data file is not served', async () => {
  const get = await start(null);
  assert.equal((await get('/media/data/troops.geojson')).status, 404);
  assert.match(await (await get('/p')).text(), /<a href="\.\/data\/troops\.geojson">Army<\/a>/);
});
