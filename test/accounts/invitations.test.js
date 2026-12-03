// Invitations: accepted when the invited, verified address signs in.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Accounts } from '../../dist/accounts/accounts.js';
import { AccountStore } from '../../dist/accounts/store.js';
import { mailFromEnv, noMail, resendMail } from '../../dist/auth/mail.js';

function fresh() {
  const accounts = new Accounts(new AccountStore(':memory:'));
  const owner = accounts.bootstrap('owner@example.com', { installationAdmin: false });
  accounts.store.ensureOrganization('acme', 'Acme');
  return { accounts, owner };
}
const signIn = (accounts, email, { subject = email, verified = true } = {}) => accounts.accountFor({ provider: 'builtin', subject, email, emailVerified: verified });

test('a new person: the first verified sign-in creates the account with the invited membership, once', () => {
  const { accounts, owner } = fresh();
  assert.equal(accounts.mayReceiveLink('new@example.com'), false);
  accounts.invite({ org: 'acme', email: 'New@Example.com', role: 'author', sites: ['docs', 'docs'], invitedBy: owner.id });
  assert.equal(accounts.mayReceiveLink('new@example.com'), true, 'an invited address may get a sign-in link');
  assert.throws(() => signIn(accounts, 'new@example.com', { verified: false }), { code: 'EMAIL_NOT_VERIFIED' });
  const account = signIn(accounts, 'new@example.com');
  assert.deepEqual(accounts.grantOf(account.id).memberships, [{ org: 'acme', role: 'author', live: false, sites: ['docs'] }]);
  assert.deepEqual(accounts.store.pendingInvitations('new@example.com'), []);
  assert.deepEqual(accounts.store.auditLog().map((e) => e.action).filter((a) => a.startsWith('invitation') || a === 'account.created'), ['invitation.created', 'account.created', 'invitation.accepted']);
});

test('an existing account invited to another organisation gets it on its next sign-in; an existing membership is not lowered', () => {
  const { accounts, owner } = fresh();
  signIn(accounts, 'owner@example.com');
  accounts.invite({ org: 'acme', email: 'owner@example.com', role: 'developer', live: true, invitedBy: null });
  signIn(accounts, 'owner@example.com');
  assert.deepEqual(accounts.grantOf(owner.id).memberships.map((m) => [m.org, m.role, m.live]), [['acme', 'developer', true], ['default', 'admin', false]]);
  assert.throws(() => accounts.invite({ org: 'acme', email: 'owner@example.com', role: 'author', invitedBy: null }), { code: 'ALREADY_MEMBER' });
});

test('expired and revoked invitations create nothing', () => {
  const { accounts } = fresh();
  accounts.store.createInvitation({ org: 'acme', email: 'late@example.com', role: 'author', live: false, sites: null, expiresAt: Date.now() - 1000, invitedBy: null });
  assert.throws(() => signIn(accounts, 'late@example.com'), { code: 'NO_ACCOUNT' });
  const revoked = accounts.invite({ org: 'acme', email: 'gone@example.com', role: 'author', invitedBy: null });
  assert.equal(accounts.store.revokeInvitation(revoked.id), true);
  assert.equal(accounts.mayReceiveLink('gone@example.com'), false);
  assert.throws(() => signIn(accounts, 'gone@example.com'), { code: 'NO_ACCOUNT' });
});

test('invitations are checked: organisation, address, sites', () => {
  const { accounts } = fresh();
  assert.throws(() => accounts.invite({ org: 'nope', email: 'a@example.com', role: 'author', invitedBy: null }), { code: 'NO_ORGANIZATION' });
  assert.throws(() => accounts.invite({ org: 'acme', email: 'not-an-address', role: 'author', invitedBy: null }), { code: 'INVALID_EMAIL' });
  assert.throws(() => accounts.invite({ org: 'acme', email: 'a@example.com', role: 'author', sites: [], invitedBy: null }), /at least one site/);
});

test('a disabled account gets no link, invited or not', () => {
  const { accounts, owner } = fresh();
  accounts.store.disableAccount(owner.id);
  assert.equal(accounts.mayReceiveLink('owner@example.com'), false);
});

test('Resend: one HTTPS call per message; a refusal names no key', async () => {
  const calls = [];
  const ok = resendMail({ apiKey: 're_secret_key', from: 'Foliwake <no-reply@example.com>', fetch: async (url, init) => (calls.push({ url, init }), new Response('{"id":"1"}', { status: 200 })) });
  await ok.send({ to: 'a@example.com', subject: 'S', text: 'T' });
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.headers.authorization, 'Bearer re_secret_key');
  assert.deepEqual(JSON.parse(calls[0].init.body), { from: 'Foliwake <no-reply@example.com>', to: ['a@example.com'], subject: 'S', text: 'T' });
  const refused = resendMail({ apiKey: 're_secret_key', from: 'x@example.com', fetch: async () => new Response('no', { status: 403 }) });
  const failure = await refused.send({ to: 'a@example.com', subject: 'S', text: 'T' }).catch((error) => error);
  assert.match(failure.message, /HTTP 403/);
  assert.doesNotMatch(failure.message, /re_secret_key/);
});

test('mail is chosen by the environment: none by default, resend with its settings', () => {
  assert.equal(mailFromEnv({}), noMail);
  assert.throws(() => mailFromEnv({ FOLIWAKE_MAIL: 'resend' }), /FOLIWAKE_RESEND_API_KEY and FOLIWAKE_MAIL_FROM/);
  assert.throws(() => mailFromEnv({ FOLIWAKE_MAIL: 'smtp' }), /knows none and resend/);
  assert.notEqual(mailFromEnv({ FOLIWAKE_MAIL: 'resend', FOLIWAKE_RESEND_API_KEY: 'k', FOLIWAKE_MAIL_FROM: 'a@example.com' }), noMail);
});
