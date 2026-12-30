// `foliwake account bootstrap` and `account link` on the server.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

import { openServerAuth } from '../../dist/auth/server-auth.js';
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

test('link: for an account; it needs the public origin', async () => {
  assert.match((await acc.cliJson('account', 'link', '--email', 'owner@example.com', ...ORIGIN)).link, /magic-link\/verify/);
  assert.equal((await acc.cli('account', 'link', '--email', 'nobody@example.com', ...ORIGIN)).code, 1);
  assert.equal((await acc.cli('account', 'link', '--email', 'owner@example.com')).code, 2);
});

test('invite: prints where to sign in; without mail it names the command that prints a link', async () => {
  const invited = await acc.cliJson('account', 'invite', '--email', 'author@example.com', '--role', 'author', ...ORIGIN);
  assert.equal(invited.email, 'author@example.com');
  assert.equal(invited.role, 'author');
  assert.equal(invited.mailed, false);
  assert.equal(invited.signIn, 'https://foliwake.example/auth/sign-in?returnTo=%2Fdevice');
  const again = await acc.cli('account', 'invite', '--email', 'owner@example.com', '--role', 'author', ...ORIGIN);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already a member/);
  const shown = await acc.cli('account', 'invite', '--email', 'dev@example.com', '--role', 'developer', ...ORIGIN);
  const command = `foliwake account link --email dev@example.com ${ORIGIN.join(' ')}`;
  const told = `No invitation mail was sent. Print a one-time sign-in link and pass it on: ${command}`;
  assert.ok(shown.stdout.includes(told), shown.stdout);
  const given = ['--config', acc.env.FOLIWAKE_CONFIG, ...ORIGIN];
  const named = await acc.cli('account', 'invite', '--email', "o'neil@example.com", '--role', 'author', ...given);
  const [, copied] = /pass it on: (foliwake .*)\n/.exec(named.stdout);
  const { stdout } = await promisify(execFile)('sh', ['-c', copied.replace(/^foliwake/, `printf '%s\\n'`)]);
  assert.deepEqual(stdout.trim().split('\n'), [
    'account',
    'link',
    ...['--email', "o'neil@example.com"],
    ...ORIGIN,
    ...['--config', acc.env.FOLIWAKE_CONFIG],
  ]);
});

/** The server's accounts, as another process on this server opens them. */
async function withAuth(work) {
  const auth = await openServerAuth({ configFile: acc.env.FOLIWAKE_CONFIG, publicOrigin: ORIGIN[1] });
  try {
    return await work(auth);
  } finally {
    await auth.close();
  }
}

const linkOf = (email) => acc.cli('account', 'link', '--email', email, ...ORIGIN);

test('link: an invited address gets one too; following it once makes the account as invited', async () => {
  const { link, account } = await acc.cliJson('account', 'link', '--email', 'Author@Example.com', ...ORIGIN);
  assert.equal(account, null, 'the account is made at the sign-in, not by the command');
  await withAuth(async ({ accounts, adapter }) => {
    assert.equal(accounts.store.accountByEmail('author@example.com'), null);
    const signedIn = await adapter.handle(new Request(link), '10.0.0.1');
    const cookie = signedIn.headers.get('set-cookie').split(';')[0];
    const identity = await adapter.identify(new Request(ORIGIN[1], { headers: { cookie } }));
    const { id } = accounts.accountFor(identity);
    assert.deepEqual(accounts.grantOf(id).memberships, [{ org: 'default', role: 'author', live: false, sites: null }]);
    const again = await adapter.handle(new Request(link), '10.0.0.1');
    assert.equal(again.headers.get('set-cookie'), null, 'a link works once');
  });
});

test('link: refused in the same words, whatever the reason', async () => {
  await withAuth(async ({ accounts }) => {
    const { store } = accounts;
    const invited = { org: 'default', role: 'author', live: false, sites: null, invitedBy: null };
    store.createInvitation({ ...invited, email: 'late@example.com', expiresAt: Date.now() - 1000 });
    const gone = store.createInvitation({ ...invited, email: 'gone@example.com', expiresAt: Date.now() + 60_000 });
    store.revokeInvitation(gone.id);
    store.disableAccount(store.createAccount({ email: 'off@example.com' }).id);
    store.createInvitation({ ...invited, email: 'off@example.com', expiresAt: Date.now() + 60_000 });
  });
  const answers = [];
  for (const name of ['nobody', 'late', 'gone', 'off']) {
    const { code, stdout, stderr } = await linkOf(`${name}@example.com`);
    assert.deepEqual([code, stdout], [1, ''], name);
    answers.push(stderr);
  }
  assert.match(answers[0], /no active account and no open invitation/);
  assert.equal(new Set(answers).size, 1);
});
