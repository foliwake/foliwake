// `foliwake account bootstrap` and `account link` on the server.
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createAcceptanceEnv } from '../acceptance/helpers.js';

let acc;
before(async () => (acc = await createAcceptanceEnv({ store: false })));
after(() => acc?.dispose());

const ORIGIN = ['--public-origin', 'https://foliwake.example'];

test('bootstrap prints a one-time link once; a second bootstrap is refused; the secret file is 0600', async () => {
  const first = await acc.cliJson('account', 'bootstrap', '--email', 'Owner@Example.com', ...ORIGIN);
  assert.equal(first.email, 'owner@example.com');
  assert.match(first.link, /^https:\/\/foliwake\.example\/auth\/api\/magic-link\/verify\?token=/);
  const again = await acc.cli('account', 'bootstrap', '--email', 'other@example.com', ...ORIGIN);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already has accounts/);
  const config = acc.env.FOLIWAKE_CONFIG;
  assert.equal((await stat(path.join(path.dirname(config), `.${path.basename(config)}.auth`, 'secret'))).mode & 0o777, 0o600);
});

test('link: for an existing account only; it needs the public origin', async () => {
  assert.match((await acc.cliJson('account', 'link', '--email', 'owner@example.com', ...ORIGIN)).link, /magic-link\/verify/);
  assert.equal((await acc.cli('account', 'link', '--email', 'nobody@example.com', ...ORIGIN)).code, 1);
  assert.equal((await acc.cli('account', 'link', '--email', 'owner@example.com')).code, 2);
});

test('invite: prints where to sign in; without mail it says so', async () => {
  const invited = await acc.cliJson('account', 'invite', '--email', 'author@example.com', '--role', 'author', ...ORIGIN);
  assert.equal(invited.email, 'author@example.com');
  assert.equal(invited.role, 'author');
  assert.equal(invited.mailed, false);
  assert.equal(invited.signIn, 'https://foliwake.example/auth/sign-in?returnTo=%2Fdevice');
  const again = await acc.cli('account', 'invite', '--email', 'owner@example.com', '--role', 'author', ...ORIGIN);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already a member/);
});
