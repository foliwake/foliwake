// `foliwake api serve` as a process: it starts on loopback, prints where to sign in, and refuses a bad origin.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createAcceptanceEnv } from '../acceptance/helpers.js';
import { AUTH_ENV } from './helpers.js';

let acc;
before(async () => (acc = await createAcceptanceEnv({ store: false })));
after(() => acc?.dispose());

test('starts, answers core with a null grant as UNAUTHORIZED, prints the login command and no secret', async () => {
  const server = await acc.start(['api', 'serve', '--port', '0'], ['Foliwake API on'], AUTH_ENV);
  const base = server.urls['Foliwake API on'];
  assert.match(server.output.stdout, new RegExp(`foliwake login ${base}`));
  assert.doesNotMatch(server.output.stdout, new RegExp(AUTH_ENV.FOLIWAKE_AUTH_SECRET));
  // The adapter's sign-in page is served by the same listener.
  assert.match(await (await fetch(`${base}/auth/sign-in?returnTo=%2Fdevice`)).text(), /E-mail me a sign-in link/);
  const response = await fetch(`${base}/api/rpc/sites.list`);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.data.coreError.code, 'UNAUTHORIZED');
  await server.stop();
});

test('a public origin with a path is refused before listening', async () => {
  const refused = await acc.cli('api', 'serve', '--port', '0', '--public-origin', 'https://foliwake.example/api');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /without a path/);
});
