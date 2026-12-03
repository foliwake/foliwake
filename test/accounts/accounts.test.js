// Our accounts: linking an identity, grants from memberships, bootstrap.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { Accounts, DEFAULT_ORG } from '../../dist/accounts/accounts.js';
import { AccountStore } from '../../dist/accounts/store.js';
import { createCaller } from '../../dist/core/index.js';
import { coreErrorOf, fakeRuntime } from '../core/helpers.js';

const fresh = () => new Accounts(new AccountStore(':memory:'));
const identity = (overrides = {}) => ({ provider: 'builtin', subject: 'sub-1', email: 'Owner@Example.com', emailVerified: true, ...overrides });

test('bootstrap: the first account is admin of the default organisation, once', () => {
  const accounts = fresh();
  const owner = accounts.bootstrap('Owner@Example.com', { installationAdmin: true });
  assert.equal(owner.email, 'owner@example.com');
  assert.deepEqual(accounts.grantOf(owner.id), { principal: `account:${owner.id}`, installation: true, memberships: [{ org: DEFAULT_ORG, role: 'admin', live: false, sites: null }] });
  assert.throws(() => accounts.bootstrap('second@example.com', { installationAdmin: true }), { code: 'ALREADY_BOOTSTRAPPED' });
  assert.deepEqual(accounts.store.auditLog().map((entry) => entry.action), ['account.bootstrapped']);
});

test('an identity links by verified e-mail once; afterwards the link decides, not the e-mail', () => {
  const accounts = fresh();
  const owner = accounts.bootstrap('owner@example.com', { installationAdmin: false });
  assert.throws(() => accounts.accountFor(identity({ emailVerified: false })), { code: 'EMAIL_NOT_VERIFIED' });
  assert.equal(accounts.accountFor(identity()).id, owner.id);
  assert.equal(accounts.accountFor(identity({ email: 'renamed@example.com', emailVerified: false })).id, owner.id, 'the provider changed the e-mail; the link holds');
  assert.throws(() => accounts.accountFor(identity({ subject: 'sub-2', email: 'stranger@example.com' })), { code: 'NO_ACCOUNT' });
  assert.ok(accounts.store.auditLog().some((entry) => entry.action === 'identity.linked'));
});

test('a grant is read at each call: roles, narrowing and removal count at once', async () => {
  const accounts = fresh();
  const owner = accounts.bootstrap('owner@example.com', { installationAdmin: false });
  const author = accounts.store.createAccount({ email: 'author@example.com' });
  accounts.store.ensureOrganization('acme', 'Acme');
  accounts.store.setMembership('acme', author.id, { role: 'author', sites: ['acme'] });
  const { runtime } = fakeRuntime({ org: 'acme' });
  assert.equal((await createCaller(runtime, { grant: accounts.grantOf(author.id) }).sites.status({ site: 'acme' })).site, 'acme');
  assert.equal((await coreErrorOf(createCaller(runtime, { grant: accounts.grantOf(owner.id) }).sites.status({ site: 'acme' }))).coreError.code, 'FORBIDDEN', 'admin of another organisation');
  accounts.store.setMembership('acme', author.id, { role: 'author', sites: ['elsewhere'] });
  assert.equal((await coreErrorOf(createCaller(runtime, { grant: accounts.grantOf(author.id) }).sites.status({ site: 'acme' }))).coreError.code, 'FORBIDDEN');
  accounts.store.removeMembership('acme', author.id);
  assert.deepEqual(accounts.grantOf(author.id).memberships, []);
  assert.equal(accounts.grantOf('acc_unknown'), null);
});

test('membership sites: an empty list is refused, duplicates collapse, and a refused update changes nothing', () => {
  const accounts = fresh();
  const author = accounts.store.createAccount({ email: 'author@example.com' });
  accounts.store.ensureOrganization('acme', 'Acme');
  accounts.store.setMembership('acme', author.id, { role: 'author', sites: ['a', 'a', 'b'] });
  assert.deepEqual(accounts.grantOf(author.id).memberships, [{ org: 'acme', role: 'author', live: false, sites: ['a', 'b'] }]);
  assert.throws(() => accounts.store.setMembership('acme', author.id, { role: 'admin', sites: [] }), /at least one site/);
  assert.throws(() => accounts.store.setMembership('acme', author.id, { role: 'admin', sites: ['c', ''] }), /at least one site/);
  assert.deepEqual(accounts.grantOf(author.id).memberships, [{ org: 'acme', role: 'author', live: false, sites: ['a', 'b'] }]);
});

test('a membership update stands or falls whole', () => {
  const accounts = fresh();
  const author = accounts.store.createAccount({ email: 'author@example.com' });
  accounts.store.ensureOrganization('acme', 'Acme');
  accounts.store.setMembership('acme', author.id, { role: 'author', sites: ['a'] });
  // An unknown organisation fails on the foreign key inside the same transaction.
  assert.throws(() => accounts.store.setMembership('missing-org', author.id, { role: 'admin', sites: ['x'] }));
  assert.deepEqual(accounts.grantOf(author.id).memberships, [{ org: 'acme', role: 'author', live: false, sites: ['a'] }]);
});

test('a disabled account signs in to nothing and holds no grant', () => {
  const accounts = fresh();
  const owner = accounts.bootstrap('owner@example.com', { installationAdmin: false });
  accounts.accountFor(identity());
  accounts.store.disableAccount(owner.id);
  assert.throws(() => accounts.accountFor(identity()), { code: 'ACCOUNT_DISABLED' });
  assert.equal(accounts.grantOf(owner.id), null);
});

test('a failed inner transaction undoes its own writes, also when the outer one catches and goes on', () => {
  const { store } = fresh();
  store.transaction(() => {
    store.createAccount({ email: 'kept@example.com' });
    assert.throws(() =>
      store.transaction(() => {
        store.createAccount({ email: 'undone@example.com' });
        throw new Error('inner fails');
      }),
    );
    store.createAccount({ email: 'after@example.com' });
  });
  assert.ok(store.accountByEmail('kept@example.com'));
  assert.ok(store.accountByEmail('after@example.com'));
  assert.equal(store.accountByEmail('undone@example.com'), null);
});

test('a BEGIN that fails because the database is busy leaves later transactions whole', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-test-accounts-'));
  const file = path.join(dir, 'accounts.sqlite');
  const store = new AccountStore(file);
  const other = new AccountStore(file);
  try {
    other.transaction(() => {
      // Holds the write lock while `store` tries to begin (its busy timeout runs out).
      assert.throws(() => store.transaction(() => store.createAccount({ email: 'blocked@example.com' })), /locked|busy/i);
    });
    store.transaction(() => store.createAccount({ email: 'later@example.com' }));
    // Committed: another connection sees it, and the failed attempt left nothing.
    assert.ok(other.accountByEmail('later@example.com'));
    assert.equal(other.accountByEmail('blocked@example.com'), null);
    assert.throws(() => store.transaction(() => { store.createAccount({ email: 'rolled@example.com' }); throw new Error('x'); }));
    assert.equal(other.accountByEmail('rolled@example.com'), null, 'a rollback after the failed BEGIN is a real rollback');
  } finally {
    store.close();
    other.close();
    await rm(dir, { recursive: true, force: true });
  }
});
