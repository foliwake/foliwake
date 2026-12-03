// `--cache varnish` of `docker install` and `docker configure` (src/docker/cache-plan.ts) on the fake engine.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import { discoverInstances } from '../../dist/docker/instance.js';
import { parseEnv } from '../../dist/docker/env-block.js';
import { runInstall } from '../../dist/docker/install.js';
import { runConfigure } from '../../dist/docker/update.js';
import { fakeContext } from './fake-docker.js';

const cleanups = [];
after(() => cleanups.forEach((fn) => fn()));
function context(options) {
  const made = fakeContext(options);
  cleanups.push(made.remove);
  return made;
}
const envOf = (made) => parseEnv(readFileSync(path.join(made.dir, 'docker', 'foliwake', '.env'), 'utf8')).values;
const composeOf = (made) => readFileSync(path.join(made.dir, 'docker', 'foliwake', 'compose.yaml'), 'utf8');

test('install --cache varnish: the server writes the VCL and BANs Varnish; Varnish on the first free port from 8090', async () => {
  const made = context({ busy: [8090] });
  await runInstall(made.ctx, { ownerEmail: 'a@example.com', cache: 'varnish' });
  const env = envOf(made);
  assert.equal(env.FOLIWAKE_CACHE, 'varnish');
  assert.equal(env.FOLIWAKE_CACHE_VCL_OUTPUT, '/varnish/default.vcl');
  assert.equal(env.FOLIWAKE_CACHE_URL, 'http://varnish:80');
  assert.equal(env.FOLIWAKE_CACHE_BACKEND, 'foliwake:8080');
  assert.equal(env.VARNISH_PORT, '8091');
  assert.match(composeOf(made), /^ {2}varnish:/m);
});

test('install without --cache: no cache settings, no Varnish; --cache-port alone is refused', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  const env = envOf(made);
  for (const key of ['FOLIWAKE_CACHE_VCL_OUTPUT', 'FOLIWAKE_CACHE_URL', 'VARNISH_PORT'])
    assert.equal(env[key], undefined, key);
  assert.doesNotMatch(composeOf(made), /^ {2}varnish:/m);
  const other = context();
  await assert.rejects(
    runInstall(other.ctx, { ownerEmail: 'a@example.com', cachePort: '9000' }),
    /--cache-port goes with --cache varnish/,
  );
  await assert.rejects(
    runInstall(other.ctx, { ownerEmail: 'a@example.com', cache: 'redis' }),
    /--cache must be none or varnish/,
  );
});

test('configure --cache varnish adds it, --cache none removes every cache setting', async () => {
  const made = context();
  await runInstall(made.ctx, { ownerEmail: 'a@example.com' });
  let [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { cache: 'varnish', cachePort: '8095' }), 0);
  assert.equal(envOf(made).VARNISH_PORT, '8095');
  assert.match(composeOf(made), /vcl:\/varnish/);
  [instance] = await discoverInstances(made.ctx);
  assert.equal(await runConfigure(made.ctx, instance, { cache: 'none' }), 0);
  const env = envOf(made);
  assert.equal(env.FOLIWAKE_CACHE, 'none');
  for (const key of ['FOLIWAKE_CACHE_VCL_OUTPUT', 'FOLIWAKE_CACHE_URL', 'FOLIWAKE_CACHE_BACKEND', 'VARNISH_PORT']) {
    assert.equal(env[key], undefined, key);
  }
  assert.doesNotMatch(composeOf(made), /varnish/);
});
