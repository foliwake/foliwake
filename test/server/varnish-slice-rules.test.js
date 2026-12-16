// The rules for slices in the Varnish configurations, as text (src/cdn/varnish-slices.ts): an installation that names
// no storage for slices gets exactly the rules it had, and a name that cannot be that storage is refused. What the
// rules do is tested on a real Varnish in test/integration/varnish-slices.test.js.
//
// The two files of test/fixtures/varnish/*-without-slices.vcl are the configurations as they were before slices. When
// another change of the rules is meant, they change with it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { vclTargetOf, writeServerVcl } from '../../dist/server/one-port/varnish-vcl.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/varnish');
const BACKEND = { backendHost: 'foliwake', backendPort: 8080 };
const [TOKEN_A, TOKEN_B] = ['example-purge-token-a', 'example-purge-token-b'];
const SITES = [
  { id: 'a', hosts: ['a.example', 'www.a.example'], purgeToken: TOKEN_A },
  { id: 'b', hosts: ['b.example'], purgeToken: TOKEN_B },
];
const RENDERERS = {
  default: (options) => renderVcl({ ...BACKEND, purgeToken: TOKEN_A, ...options }),
  sites: (options) => renderSitesVcl({ ...BACKEND, sites: SITES, ...options }),
};

for (const [name, render] of Object.entries(RENDERERS)) {
  test(`${name}: without a storage for slices the configuration is what it was`, async () => {
    const before = readFileSync(path.join(FIXTURES, `${name}-without-slices.vcl`), 'utf8');
    for (const options of [{}, { sliceStorage: null }, { sliceStorage: undefined }]) {
      assert.equal(await render(options), before);
    }
  });

  test(`${name}: with one, nothing is taken away and no place is left unfilled`, async () => {
    const [before, after] = [await render(), await render({ sliceStorage: 'cuts' })];
    const lines = after.split('\n');
    let at = 0;
    for (const line of before.split('\n')) {
      at = lines.indexOf(line, at) + 1;
      assert.ok(at > 0, `missing or moved: ${line}`);
    }
    assert.doesNotMatch(after, /@[A-Z_]+@/);
    assert.match(after, /set beresp\.storage = storage\.cuts;/);
  });

  test(`${name}: a name that Varnish gives itself, or that is no name, is refused`, async () => {
    for (const sliceStorage of ['', 's0', 's1', 'Transient', 'a b', 'a;b', '1a', 'a-b', 'x'.repeat(32)]) {
      await assert.rejects(async () => render({ sliceStorage }), /the storage of slices must be/, sliceStorage);
    }
  });
}

test('FOLIWAKE_CACHE_SLICE_STORAGE reaches the configuration that the server writes', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-slice-rules-'));
  try {
    const folder = path.join(dir, 'varnish');
    const env = { FOLIWAKE_CACHE_VCL_OUTPUT: path.join(folder, 'default.vcl') };
    const site = { id: 'a', liveHosts: ['a.example'], cache: { token: TOKEN_A, tokenFile: path.join(dir, 'token') } };
    const project = { sites: new Map([['a', site]]) };
    const written = async (settings) => {
      await writeServerVcl(project, vclTargetOf({ ...env, ...settings }, 8080));
      return readFileSync(env.FOLIWAKE_CACHE_VCL_OUTPUT, 'utf8');
    };
    assert.doesNotMatch(await written({}), /slice/i);
    assert.doesNotMatch(await written({ FOLIWAKE_CACHE_SLICE_STORAGE: '' }), /slice/i);
    assert.match(await written({ FOLIWAKE_CACHE_SLICE_STORAGE: 'slices' }), /storage\.slices;/);

    // Rules for another Varnish go to a file of their own: the other one stays, and no half-written file is left.
    const own = { FOLIWAKE_CACHE_VCL_OUTPUT: path.join(folder, 'slices.vcl'), FOLIWAKE_CACHE_SLICE_STORAGE: 'own' };
    await written(own);
    assert.match(readFileSync(own.FOLIWAKE_CACHE_VCL_OUTPUT, 'utf8'), /storage\.own;/);
    assert.match(readFileSync(env.FOLIWAKE_CACHE_VCL_OUTPUT, 'utf8'), /storage\.slices;/);
    assert.deepEqual(readdirSync(folder).sort(), ['default.vcl', 'slices.vcl']);

    const refused = () => vclTargetOf({ ...env, FOLIWAKE_CACHE_SLICE_STORAGE: 's0' }, 8080);
    assert.throws(refused, /the storage of slices must be/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
