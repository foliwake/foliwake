// Members, invitations and CLI keys through core:
// the schema, then the role, then the accounts database's own rules.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { Accounts } from '../../dist/accounts/accounts.js';
import { openPeople } from '../../dist/accounts/people.js';
import { AccountStore } from '../../dist/accounts/store.js';
import { memoryMail } from '../../dist/auth/mail.js';
import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { AuthStore } from '../../dist/http/auth-store.js';
import { coreErrorOf } from './helpers.js';

const SIGN_IN = 'https://foliwake.example/auth/sign-in?returnTo=%2F';
const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

const site = (id, org) => ({ id, org, privateValues: { words: [] } });

async function world({ mail = memoryMail(), limits } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'foliwake-people-'));
  const file = path.join(dir, 'accounts.sqlite');
  const store = new AccountStore(file);
  const accounts = new Accounts(store);
  const owner = accounts.bootstrap('owner@example.com', { installationAdmin: false });
  store.ensureOrganization('acme', 'Acme');
  const people = openPeople({ accounts, accountsFile: file, mail, signIn: SIGN_IN, limits });
  cleanup.push(async () => {
    people.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const runtime = { sites: async () => [site('alpha', 'default'), site('beta', 'default'), site('rocket', 'acme')], logDetail: () => {}, people };
  const member = (email, value) => {
    const account = store.createAccount({ email });
    store.setMembership('default', account.id, value);
    return account;
  };
  const as = (account) => createCaller(runtime, { grant: accounts.grantOf(account.id) });
  return { dir, file, store, accounts, owner, people, runtime, member, as, mail };
}

const all = { role: 'admin', live: false, sites: null };

test('who sees the members: admins and developers of the organisation; authors and outsiders do not', async () => {
  const w = await world();
  const dev = w.member('dev@example.com', { role: 'developer', sites: ['alpha'] });
  const author = w.member('author@example.com', { role: 'author' });
  const listed = await w.as(dev).org.members.list({ org: 'default' });
  assert.deepEqual(listed.map((m) => [m.email, m.role, m.sites]), [['author@example.com', 'author', null], ['dev@example.com', 'developer', ['alpha']], ['owner@example.com', 'admin', null]]);
  assert.equal((await coreErrorOf(w.as(author).org.members.list({ org: 'default' }))).coreError.code, 'ROLE_FORBIDS');
  assert.equal((await coreErrorOf(w.as(dev).org.members.list({ org: 'acme' }))).coreError.code, 'FORBIDDEN');
  assert.equal((await coreErrorOf(w.as(dev).org.invitations.list({ org: 'default' }))).coreError.code, 'ROLE_FORBIDS');
  assert.deepEqual((await w.as(author).org.list()).map((o) => [o.id, o.membership.role]), [['default', 'author']]);
  assert.deepEqual((await createOperatorCaller(w.runtime).org.list()).map((o) => [o.id, o.membership]), [['acme', null], ['default', null]]);
});

test('change a role with expect: a stale read is refused, the grant changes at once, the audit names the account', async () => {
  const w = await world();
  const author = w.member('author@example.com', { role: 'author' });
  const admin = w.as(w.owner);
  const changed = await admin.org.members.update({ org: 'default', account: author.id, value: { role: 'developer', live: true, sites: ['beta', 'alpha'] }, expect: { role: 'author', live: false, sites: null } });
  assert.deepEqual([changed.role, changed.live, changed.sites], ['developer', true, ['alpha', 'beta']]);
  assert.deepEqual(w.accounts.grantOf(author.id).memberships, [{ org: 'default', role: 'developer', live: true, sites: ['alpha', 'beta'] }]);
  const stale = await coreErrorOf(admin.org.members.update({ org: 'default', account: author.id, value: { role: 'admin', live: false, sites: null }, expect: { role: 'author', live: false, sites: null } }));
  assert.deepEqual([stale.coreError.code, stale.coreError.category], ['MEMBERSHIP_CHANGED', 'conflict']);
  // The live flag belongs to developers: an author keeps none, whatever was sent.
  const back = await admin.org.members.update({ org: 'default', account: author.id, value: { role: 'author', live: true, sites: null }, expect: { role: 'developer', live: true, sites: ['beta', 'alpha'] } });
  assert.equal(back.live, false);
  const entry = w.store.auditLog().findLast((e) => e.action === 'membership.changed');
  assert.equal(entry.accountId, w.owner.id);
  assert.deepEqual(entry.details.to, { role: 'author', live: false, sites: null });
  assert.equal((await coreErrorOf(admin.org.members.update({ org: 'default', account: author.id, value: { role: 'author', live: false, sites: ['rocket'] }, expect: { role: 'author', live: false, sites: null } }))).coreError.code, 'SITE_UNKNOWN', 'a site of another organisation');
  assert.equal((await coreErrorOf(admin.org.members.update({ org: 'default', account: author.id, value: { role: 'author', live: false, sites: [] }, expect: { role: 'author', live: false, sites: null } }))).code, 'BAD_REQUEST', 'an empty narrowing');
});

test('the last full admin cannot be demoted, narrowed or removed; with a second one it can', async () => {
  const w = await world();
  const admin = w.as(w.owner);
  for (const value of [{ role: 'developer', live: false, sites: null }, { role: 'admin', live: false, sites: ['alpha'] }]) {
    const failure = await coreErrorOf(admin.org.members.update({ org: 'default', account: w.owner.id, value, expect: all }));
    assert.deepEqual([failure.coreError.code, failure.coreError.category], ['LAST_ADMIN', 'refused']);
  }
  assert.equal((await coreErrorOf(admin.org.members.remove({ org: 'default', account: w.owner.id, expect: all }))).coreError.code, 'LAST_ADMIN');
  // A disabled admin does not count.
  const disabled = w.member('gone@example.com', all);
  w.store.disableAccount(disabled.id);
  assert.equal((await coreErrorOf(admin.org.members.remove({ org: 'default', account: w.owner.id, expect: all }))).coreError.code, 'LAST_ADMIN');
  const second = w.member('second@example.com', all);
  await admin.org.members.remove({ org: 'default', account: w.owner.id, expect: all });
  assert.deepEqual(w.accounts.grantOf(w.owner.id).memberships, [], 'removed at once');
  assert.equal((await coreErrorOf(w.as(w.owner).org.members.list({ org: 'default' }))).coreError.code, 'FORBIDDEN', 'the removed admin is out (its grant read again, as a server does per request)');
  assert.equal((await coreErrorOf(w.as(second).org.members.remove({ org: 'default', account: second.id, expect: all }))).coreError.code, 'LAST_ADMIN');
});

test('only a full admin of the organisation manages people: not a narrowed admin, not a developer', async () => {
  const w = await world();
  const narrowed = w.member('narrow@example.com', { role: 'admin', sites: ['alpha'] });
  const dev = w.member('dev@example.com', { role: 'developer', live: true });
  for (const who of [narrowed, dev]) {
    const failure = await coreErrorOf(w.as(who).org.invitations.create({ org: 'default', email: 'x@example.com', value: { role: 'author', live: false, sites: null } }));
    assert.equal(failure.coreError.code, 'ROLE_FORBIDS');
    assert.equal((await coreErrorOf(w.as(who).org.members.remove({ org: 'default', account: w.owner.id, expect: all }))).coreError.code, 'ROLE_FORBIDS');
  }
});

test('invite by e-mail: mailed, listed, one open invitation per address, resend replaces it, revoke ends it', async () => {
  const w = await world();
  const admin = w.as(w.owner);
  const sent = await admin.org.invitations.create({ org: 'default', email: 'New@Example.com', value: { role: 'developer', live: true, sites: ['alpha'] } });
  assert.deepEqual([sent.mailed, sent.signIn, sent.invitation.email, sent.invitation.invitedBy, sent.invitation.sites], [true, SIGN_IN, 'new@example.com', 'owner@example.com', ['alpha']]);
  assert.equal(w.mail.sent.length, 1);
  assert.match(w.mail.sent[0].text, /organisation "default" on Foliwake as developer/);
  assert.equal((await coreErrorOf(admin.org.invitations.create({ org: 'default', email: 'new@example.com', value: { role: 'author', live: false, sites: null } }))).coreError.code, 'ALREADY_INVITED');
  assert.equal((await coreErrorOf(admin.org.invitations.create({ org: 'default', email: 'owner@example.com', value: { role: 'author', live: false, sites: null } }))).coreError.code, 'ALREADY_MEMBER');
  assert.equal((await coreErrorOf(admin.org.invitations.create({ org: 'default', email: 'not-an-address', value: { role: 'author', live: false, sites: null } }))).coreError.code, 'INVALID_EMAIL');

  const again = await admin.org.invitations.resend({ org: 'default', invitation: sent.invitation.id });
  assert.notEqual(again.invitation.id, sent.invitation.id);
  assert.deepEqual([again.invitation.role, again.invitation.live, again.invitation.sites], ['developer', true, ['alpha']]);
  assert.equal(w.mail.sent.length, 2);
  assert.deepEqual((await admin.org.invitations.list({ org: 'default' })).map((i) => i.id), [again.invitation.id], 'the old one is revoked');
  assert.equal((await coreErrorOf(admin.org.invitations.revoke({ org: 'acme', invitation: again.invitation.id }))).coreError.code, 'FORBIDDEN', 'not a member of the other organisation');
  assert.equal((await coreErrorOf(createOperatorCaller(w.runtime).org.invitations.revoke({ org: 'acme', invitation: again.invitation.id }))).coreError.code, 'INVITATION_UNKNOWN', 'not through another organisation');
  await admin.org.invitations.revoke({ org: 'default', invitation: again.invitation.id });
  assert.deepEqual(await admin.org.invitations.list({ org: 'default' }), []);
  assert.deepEqual(w.store.auditLog().filter((e) => e.action.startsWith('invitation')).map((e) => [e.action, e.accountId]), [
    ['invitation.created', w.owner.id],
    ['invitation.created', w.owner.id],
    ['invitation.resent', w.owner.id],
    ['invitation.revoked', w.owner.id],
  ]);
});

test('invitation mail is limited per inviter in an organisation and per address, before any mail goes out', async () => {
  const w = await world({ limits: { perInviter: 3, perAddress: 2 } });
  const admin = w.as(w.owner);
  const value = { role: 'author', live: false, sites: null };
  // Per address: an invite and a resend, then the next resend is refused, with no mail and the open one kept.
  const first = await admin.org.invitations.create({ org: 'default', email: 'spam@example.com', value });
  const second = await admin.org.invitations.resend({ org: 'default', invitation: first.invitation.id });
  const limited = await coreErrorOf(admin.org.invitations.resend({ org: 'default', invitation: second.invitation.id }));
  assert.deepEqual([limited.code, limited.coreError.code, limited.coreError.category, limited.coreError.retryable], ['TOO_MANY_REQUESTS', 'INVITATIONS_LIMITED', 'busy', true]);
  assert.equal(w.mail.sent.length, 2);
  assert.deepEqual((await admin.org.invitations.list({ org: 'default' })).map((i) => i.id), [second.invitation.id], 'a refused resend does not revoke the open invitation');
  // Per inviter: the third invitation of this admin in the window is the last one.
  await admin.org.invitations.create({ org: 'default', email: 'one@example.com', value });
  assert.equal((await coreErrorOf(admin.org.invitations.create({ org: 'default', email: 'two@example.com', value }))).coreError.code, 'INVITATIONS_LIMITED');
  assert.equal(w.mail.sent.length, 3);
  // Another admin of the organisation has a count of its own; the address limit counts every organisation.
  const other = w.member('second-admin@example.com', all);
  await w.as(other).org.invitations.create({ org: 'default', email: 'two@example.com', value });
  w.store.setMembership('acme', other.id, all);
  assert.equal((await coreErrorOf(w.as(other).org.invitations.create({ org: 'acme', email: 'spam@example.com', value }))).coreError.code, 'INVITATIONS_LIMITED');
});

test('two processes inviting the same address at once: one open invitation, the other ALREADY_INVITED', async () => {
  const w = await world();
  // A second process on the same database file.
  const store2 = new AccountStore(w.file);
  const people2 = openPeople({ accounts: new Accounts(store2), accountsFile: w.file, mail: memoryMail(), signIn: SIGN_IN });
  cleanup.push(async () => { people2.close(); store2.close(); });
  const value = { role: 'author', live: false, sites: null };
  // The seam: right after the first request found no open invitation, and before it inserts, the second one runs to its end.
  const check = w.store.pendingInvitations.bind(w.store);
  let during = null;
  w.store.pendingInvitations = (email) => {
    const found = check(email);
    if (!during) during = people2.invite('default', 'race@example.com', value, 'operator:cli').then(() => 'invited', (error) => error);
    return found;
  };
  const first = await w.people.invite('default', 'race@example.com', value, 'operator:cli');
  w.store.pendingInvitations = check;
  const second = await during;
  assert.ok(second instanceof Error, 'the second request could not write while the first one held the database');
  assert.notEqual(second.code, undefined);
  assert.deepEqual(w.store.pendingInvitations('race@example.com').map((i) => i.id), [first.invitation.id]);
  // Tried again, it sees the first one.
  await assert.rejects(people2.invite('default', 'race@example.com', value, 'operator:cli'), (error) => error.code === 'ALREADY_INVITED');
});

test('without mail, or when mail fails, the answer says so and carries the sign-in address', async () => {
  const w = await world({ mail: null });
  const sent = await w.as(w.owner).org.invitations.create({ org: 'default', email: 'a@example.com', value: { role: 'author', live: false, sites: null } });
  assert.deepEqual([sent.mailed, sent.signIn], [false, SIGN_IN]);
  const failing = await world({ mail: { send: async () => { throw new Error('provider down'); } } });
  assert.equal((await failing.as(failing.owner).org.invitations.create({ org: 'default', email: 'b@example.com', value: { role: 'author', live: false, sites: null } })).mailed, false);
});

test('the operator acts too; the audit records who', async () => {
  const w = await world();
  await createOperatorCaller(w.runtime).org.invitations.create({ org: 'acme', email: 'a@example.com', value: { role: 'admin', live: false, sites: null } });
  const author = w.member('author@example.com', { role: 'author' });
  await createOperatorCaller(w.runtime).org.members.update({ org: 'default', account: author.id, value: { role: 'developer', live: false, sites: null }, expect: { role: 'author', live: false, sites: null } });
  const entry = w.store.auditLog().findLast((e) => e.action === 'membership.changed');
  assert.deepEqual([entry.accountId, entry.details.by], [null, 'operator:cli']);
});

/** A CLI key of an account, issued through the device flow's store. */
function keyFor(file, accountId, host) {
  const keys = new AuthStore(file);
  const now = Date.now();
  const { deviceCode, userCode } = keys.createDeviceRequest({ client: 'foliwake-cli', host, now, ttlMs: 60_000, intervalS: 5 });
  keys.decide(userCode, now, { approve: accountId });
  const issued = keys.issueKey(deviceCode, now, () => true);
  keys.close();
  return issued.key;
}

test('signed-in computers: an account lists and revokes its own keys only', async () => {
  const w = await world();
  const other = w.member('other@example.com', { role: 'author' });
  keyFor(w.file, w.owner.id, 'laptop');
  keyFor(w.file, w.owner.id, 'desktop');
  keyFor(w.file, other.id, 'theirs');
  const mine = await w.as(w.owner).account.keys.list();
  assert.deepEqual(mine.map((k) => [k.name, k.client]), [['laptop', 'foliwake-cli'], ['desktop', 'foliwake-cli']]);
  assert.ok(mine[0].expiresAt > Date.now() + 89 * 24 * 3600 * 1000);
  const [theirs] = await w.as(other).account.keys.list();
  assert.equal((await coreErrorOf(w.as(w.owner).account.keys.revoke({ key: theirs.id }))).coreError.code, 'KEY_UNKNOWN');
  await w.as(w.owner).account.keys.revoke({ key: mine[0].id });
  assert.deepEqual((await w.as(w.owner).account.keys.list()).map((k) => k.name), ['desktop']);
  assert.deepEqual(await w.as(w.owner).account.keys.revokeAll(), { revoked: 1 });
  assert.deepEqual(await w.as(w.owner).account.keys.list(), []);
  assert.equal((await w.as(other).account.keys.list()).length, 1, 'another account’s keys stay');
  assert.deepEqual(await w.as(w.owner).account.me(), { account: { id: w.owner.id, email: 'owner@example.com', name: null }, installation: false });
  assert.equal((await coreErrorOf(createOperatorCaller(w.runtime).account.keys.list())).coreError.code, 'NO_ACCOUNT');
});

test('a runtime without accounts refuses these procedures', async () => {
  const runtime = { sites: async () => [], logDetail: () => {} };
  const failure = await coreErrorOf(createOperatorCaller(runtime).org.list());
  assert.equal(failure.coreError.code, 'ACCOUNTS_UNAVAILABLE');
});

test('org.create: the installation only; its account becomes admin, the id is a host label, an existing id conflicts', async () => {
  const w = await world();
  const installation = { principal: `account:${w.owner.id}`, installation: true, memberships: [] };
  const core = createCaller(w.runtime, { grant: installation });
  const created = await core.org.create({ id: 'rocket-labs', name: 'Rocket Labs' });
  assert.deepEqual(created, { id: 'rocket-labs', name: 'Rocket Labs', membership: { role: 'admin', live: false, sites: null } });
  assert.deepEqual(w.store.memberships(w.owner.id).find((m) => m.org === 'rocket-labs'), { org: 'rocket-labs', role: 'admin', live: false, sites: null });
  assert.deepEqual(w.store.auditLog().at(-1), { accountId: w.owner.id, action: 'org.create', org: 'rocket-labs', details: { name: 'Rocket Labs', admin: w.owner.id } });
  assert.equal((await coreErrorOf(core.org.create({ id: 'rocket-labs', name: 'Again' }))).coreError.code, 'ORGANIZATION_EXISTS');
  await assert.rejects(core.org.create({ id: 'Bad--Id', name: 'x' }));
  const byOperator = await createOperatorCaller(w.runtime).org.create({ id: 'ops', name: 'Ops' });
  assert.equal(byOperator.membership, null, 'the operator is no member');
  const orgAdmin = w.member('boss@example.com', { role: 'admin' });
  assert.equal((await coreErrorOf(w.as(orgAdmin).org.create({ id: 'mine', name: 'Mine' }))).coreError.code, 'INSTALLATION_REQUIRED');
  assert.equal((await coreErrorOf(createCaller(w.runtime, { grant: null }).org.create({ id: 'anon', name: 'Anon' }))).coreError.code, 'UNAUTHORIZED');
});
