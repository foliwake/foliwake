// FOLIWAKE_SLICES, the one setting that turns on the slices of large indexed files (releases-delivery.md §8.6.9).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { startOriginSet } from '../../dist/server/one-port/origins.js';
import { SettingsError, serverSettings } from '../../dist/server/one-port/settings.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { request } from '../helpers/ranges-only-site.js';
import { ODD_SIZE, SLICE, bytesOfSlice, indexedFile, sliceAddress } from '../helpers/slice-site.js';
import { releaseObjects } from '../origin-streaming/fake-s3.mjs';

test('off unless it is set; an empty value is unset', () => {
  assert.equal(serverSettings({}).slices, null);
  assert.equal(serverSettings({ FOLIWAKE_SLICES: '' }).slices, null);
  assert.equal(serverSettings({ FOLIWAKE_SLICES: '16k' }).slices, '16k');
});

test('any other value is refused with what it may be', () => {
  for (const value of ['1', 'on', '16K', '32k', '16384', ' 16k']) {
    const isNamed = (error) => error instanceof SettingsError && /FOLIWAKE_SLICES must be 16k/.test(error.message);
    assert.throws(() => serverSettings({ FOLIWAKE_SLICES: value }), isNamed, value);
  }
});

test('with a Varnish configuration to write, it needs a storage for slices: they would fill that of the pages', () => {
  const varnish = { FOLIWAKE_CACHE_VCL_OUTPUT: '/varnish/default.vcl' };
  const isNamed = (error) => error instanceof SettingsError && /FOLIWAKE_CACHE_SLICE_STORAGE/.test(error.message);
  for (const storage of [{}, { FOLIWAKE_CACHE_SLICE_STORAGE: '' }]) {
    assert.throws(() => serverSettings({ ...varnish, ...storage, FOLIWAKE_SLICES: '16k' }), isNamed);
    assert.equal(serverSettings({ ...varnish, ...storage }).slices, null);
  }
  const named = { ...varnish, FOLIWAKE_CACHE_SLICE_STORAGE: 'slices' };
  assert.equal(serverSettings({ ...named, FOLIWAKE_SLICES: '16k' }).slices, '16k');
  assert.equal(serverSettings(named).slices, null, 'the storage alone turns nothing on');
});

const HOST = 'cut.localhost';

/** A server's configuration with one site in a local folder, whose release lists `file`. */
async function configuredSite(dir, file) {
  const storage = { endpoint: pathToFileURL(path.join(dir, 'storage')).href, bucket: 'cut' };
  const store = openStore({ ...storage, region: 'us-east-1', accessKeyId: 'x', secretAccessKey: 'x' });
  await ensureBucket(store);
  const { objects } = releaseObjects({ mediaKeys: [file.key] });
  for (const [key, { bytes }] of Object.entries(objects)) await store.putCreateOnly(key, bytes);
  await store.putCreateOnly(file.key, file.bytes);
  const source = { id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } };
  const hosts = { liveHosts: [HOST], previewBaseHost: `preview.${HOST}` };
  const code = { root: './cut', repository: null };
  const site = { id: 'cut', code, sources: [source], stateDir: './state', storage, ...hosts };
  const configFile = path.join(dir, 'foliwake.config.json');
  writeFileSync(configFile, JSON.stringify({ version: 1, sites: [site] }));
  return configFile;
}

test(
  'the sites of `foliwake server` have slices with the setting, and none without it',
  { timeout: 60_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-slices-'));
    const file = indexedFile(ODD_SIZE);
    const server = http.createServer((req, res) => origins.live(req, res));
    let origins;
    try {
      const configFile = await configuredSite(dir, file);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      for (const [env, status, offer] of [
        [{ FOLIWAKE_SLICES: '16k' }, 200, '16k'],
        [{}, 404, undefined],
      ]) {
        const { slices } = serverSettings(env);
        origins = await startOriginSet({ configFile, log() {}, slices });
        const slice = await request(port, sliceAddress(file, 1), { host: HOST });
        assert.equal(slice.status, status);
        assert.equal(slice.body.equals(bytesOfSlice(file, 1)), status === 200);
        const part = await request(port, file.path, { host: HOST, headers: { Range: `bytes=0-${SLICE - 1}` } });
        assert.deepEqual([part.status, part.headers['x-foliwake-slices']], [206, offer]);
        origins.close();
      }
    } finally {
      server.close();
      closeLocalStores();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
