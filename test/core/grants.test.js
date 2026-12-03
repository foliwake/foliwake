// Who may read a site: validate, then permissions, then work.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createCaller, createOperatorCaller, createServiceCaller } from '../../dist/core/index.js';
import { roleAllows } from '../../dist/core/permissions.js';
import { asRole, coreErrorOf, fakeRuntime, memberOf, operator } from './helpers.js';

test('a member of the organisation that owns the site reads it; no organisation is passed', async () => {
  const { runtime } = fakeRuntime({ org: 'acme' });
  const answer = await createCaller(runtime, { grant: memberOf('acme') }).sites.status({ site: 'acme' });
  assert.equal(answer.org, 'acme');
});

test('a site without a named organisation belongs to the default one', async () => {
  const { runtime } = fakeRuntime();
  const answer = await createCaller(runtime, { grant: memberOf('default') }).sites.status({ site: 'acme' });
  assert.equal(answer.org, 'default');
});

test('another organisation’s site is FORBIDDEN, before anything is opened', async () => {
  const { runtime, calls } = fakeRuntime({ org: 'acme' });
  const failure = await coreErrorOf(createCaller(runtime, { grant: memberOf('other') }).sites.status({ site: 'acme' }));
  assert.equal(failure.code, 'FORBIDDEN');
  assert.deepEqual([failure.coreError.code, failure.coreError.category, failure.coreError.retryable], ['FORBIDDEN', 'forbidden', false]);
  assert.equal(calls.opened, 0);
});

test('no grant is UNAUTHORIZED, for every operation that needs one, before anything is opened', async () => {
  const { runtime, calls } = fakeRuntime();
  const caller = createCaller(runtime, { grant: null });
  for (const call of [caller.sites.status({ site: 'acme' }), caller.whoami()]) {
    const failure = await coreErrorOf(call);
    assert.equal(failure.code, 'UNAUTHORIZED');
    assert.equal(failure.coreError.category, 'unauthorized');
  }
  assert.equal(calls.opened, 0);
});

test('the operator has installation authority: any organisation’s site', async () => {
  const { runtime } = fakeRuntime({ org: 'acme' });
  const answer = await createOperatorCaller(runtime).sites.status({ site: 'acme' });
  assert.equal(answer.org, 'acme');
});

test('a service caller has what SERVICE_GRANTS states for it, no more', async () => {
  const caller = createServiceCaller(fakeRuntime({ org: 'acme' }).runtime, 'service:integration');
  assert.deepEqual(await caller.whoami(), { principal: 'service:integration', installation: false, memberships: [{ org: 'default', role: 'author', live: false, sites: null }] });
  assert.equal((await coreErrorOf(caller.sites.status({ site: 'acme' }))).code, 'FORBIDDEN');
  assert.equal((await createServiceCaller(fakeRuntime().runtime, 'service:integration').sites.status({ site: 'acme' })).org, 'default');
});

test('an unknown site is not found', async () => {
  const { runtime, calls } = fakeRuntime();
  const failure = await coreErrorOf(createOperatorCaller(runtime).sites.status({ site: 'nope' }));
  assert.equal(failure.coreError.code, 'SITE_UNKNOWN');
  assert.equal(failure.code, 'NOT_FOUND');
  assert.equal(calls.opened, 0);
});

test('the input is checked before permissions: bad input without a grant is still invalid input', async () => {
  const caller = createCaller(fakeRuntime().runtime, { grant: null });
  for (const input of [{}, { site: '' }, { site: 'acme', extra: 1 }]) {
    const failure = await coreErrorOf(caller.sites.status(input));
    assert.equal(failure.code, 'BAD_REQUEST');
    assert.equal(failure.coreError.code, 'INVALID_INPUT');
    assert.ok(failure.coreError.fields.length > 0);
  }
});

test('refusals repeat neither the site nor the organisation asked for', async () => {
  const hostile = '/srv/private/thing';
  const { runtime } = fakeRuntime({ org: 'acme' });
  const refusals = [
    await coreErrorOf(createCaller(runtime, { grant: memberOf(hostile) }).sites.status({ site: 'acme' })),
    await coreErrorOf(createCaller(runtime, { grant: memberOf('acme') }).sites.status({ site: hostile })),
  ];
  for (const failure of refusals) assert.doesNotMatch(failure.coreError.message, /srv|private/);
});

test('whoami answers the grant', async () => {
  assert.deepEqual(await createOperatorCaller(fakeRuntime().runtime).whoami(), operator);
});

test('narrowed to some sites: the others of the same organisation are FORBIDDEN', async () => {
  const { runtime } = fakeRuntime({ org: 'acme' });
  assert.equal((await createCaller(runtime, { grant: asRole('acme', 'author', { sites: ['acme'] }) }).sites.status({ site: 'acme' })).site, 'acme');
  const failure = await coreErrorOf(createCaller(runtime, { grant: asRole('acme', 'author', { sites: ['other-site'] }) }).sites.status({ site: 'acme' }));
  assert.equal(failure.coreError.code, 'FORBIDDEN');
});

test('every role reads; the role table matches the owner’s roles', () => {
  const table = (action) => ['admin', 'developer', 'author'].map((role) => [roleAllows(role, false, action), roleAllows(role, true, action)]);
  assert.deepEqual(table('read'), [[true, true], [true, true], [true, true]]);
  assert.deepEqual(table('preview'), [[true, true], [true, true], [true, true]]);
  assert.deepEqual(table('publish.live'), [[true, true], [false, true], [true, true]]);
  assert.deepEqual(table('branches.write'), [[true, true], [true, true], [false, false]]);
  assert.deepEqual(table('code.prepare'), [[true, true], [true, true], [false, false]]);
  assert.deepEqual(table('code.release'), [[true, true], [false, true], [false, false]]);
  assert.deepEqual(table('release.rollback'), [[true, true], [false, true], [false, false]]);
  assert.deepEqual(table('site.admin'), [[true, true], [false, false], [false, false]]);
});

const SR = (c) => `sr_${c.repeat(32)}`;
const CD = `cd_${'c'.repeat(64)}`;

test('the long operations check the role before any work: ROLE_FORBIDS', async () => {
  const { runtime, calls } = fakeRuntime({ org: 'acme' });
  const as = (role, live = false) => createCaller(runtime, { grant: asRole('acme', role, { live }) });
  const refused = async (call) => (await coreErrorOf(call)).coreError.code;
  assert.equal(await refused(as('author').channels.rollback({ site: 'acme', to: SR('a'), expect: { live: SR('b') } })), 'ROLE_FORBIDS');
  assert.equal(await refused(as('developer').channels.rollback({ site: 'acme', to: SR('a'), expect: { live: SR('b') } })), 'ROLE_FORBIDS');
  assert.equal(await refused(as('developer').channels.unpublish({ site: 'acme', pages: ['help'], expect: { live: SR('b') } })), 'ROLE_FORBIDS');
  assert.equal(await refused(as('author').migration.prepare({ site: 'acme', code: CD })), 'ROLE_FORBIDS');
  assert.equal(await refused(as('author').migration.commit({ site: 'acme', expect: { preview: SR('a'), code: CD } })), 'ROLE_FORBIDS');
  assert.equal(await refused(as('developer').migration.commit({ site: 'acme', expect: { preview: SR('a'), code: CD } })), 'ROLE_FORBIDS');
  assert.equal(calls.opened, 0);
});

test('the procedures moved from the old command line check the role first: ROLE_FORBIDS, nothing opened', async () => {
  const { runtime, calls } = fakeRuntime({ org: 'acme' });
  const as = (role, live = false) => createCaller(runtime, { grant: asRole('acme', role, { live }) });
  const refused = async (call) => (await coreErrorOf(call)).coreError.code;
  const SEL = `sel_${'d'.repeat(32)}`;
  // code.prepare and branch writes: admin and developer; an author may not.
  assert.equal(await refused(as('author').code.prepare({ site: 'acme' })), 'ROLE_FORBIDS');
  for (const role of ['author']) {
    assert.equal(await refused(as(role).branches.update({ site: 'acme', branch: 'feature', from: { code: CD }, expect: { selection: null } })), 'ROLE_FORBIDS');
    assert.equal(await refused(as(role).branches.remove({ site: 'acme', branch: 'feature', expect: { selection: SEL } })), 'ROLE_FORBIDS');
    assert.equal(await refused(as(role).branches.bootstrap({ site: 'acme' })), 'ROLE_FORBIDS');
  }
  // Live code: admin, or a developer with the live flag.
  for (const grant of [as('author'), as('author', true), as('developer')]) {
    assert.equal(await refused(grant.code.release({ site: 'acme', code: CD, expect: { live: SR('a') } })), 'ROLE_FORBIDS');
    assert.equal(await refused(grant.code.rollback({ site: 'acme', to: CD, expect: { live: SR('a') } })), 'ROLE_FORBIDS');
  }
  // Binding a bucket and assigning page ownership: admin only.
  for (const role of ['developer', 'author']) {
    assert.equal(await refused(as(role, true).sites.adopt({ site: 'acme' })), 'ROLE_FORBIDS');
    assert.equal(await refused(as(role, true).sources.adoptPages({ site: 'acme', source: 'git' })), 'ROLE_FORBIDS');
    assert.equal(await refused(as(role, true).sources.replacePage({ site: 'acme', path: '/help', with: 'file-1', confirm: true })), 'ROLE_FORBIDS');
  }
  // Another organisation's site: FORBIDDEN for every one of them.
  const other = createCaller(runtime, { grant: memberOf('other') });
  for (const call of [other.code.prepare({ site: 'acme' }), other.code.release({ site: 'acme', code: CD, expect: { live: SR('a') } }), other.code.rollback({ site: 'acme', to: CD, expect: { live: SR('a') } }), other.branches.update({ site: 'acme', branch: 'f', from: { rev: 'HEAD' }, expect: { sequence: 1 } }), other.branches.remove({ site: 'acme', branch: 'f', expect: { sequence: 1 } }), other.branches.bootstrap({ site: 'acme' }), other.sites.adopt({ site: 'acme' }), other.sources.adoptPages({ site: 'acme', source: 'git' }), other.sources.replacePage({ site: 'acme', path: '/help', with: 'file-1', confirm: false }), other.channels.unpreview({ site: 'acme', path: '/help', expect: { preview: SR('a') } })]) {
    assert.equal(await refused(call), 'FORBIDDEN');
  }
  assert.equal(calls.opened, 0);
});

test('writes that change what people see require expect; the input is checked before the role', async () => {
  const caller = createCaller(fakeRuntime({ org: 'acme' }).runtime, { grant: null });
  const invalid = async (call) => (await coreErrorOf(call)).coreError.code;
  for (const call of [
    caller.code.release({ site: 'acme', code: CD }),
    caller.code.rollback({ site: 'acme', to: CD }),
    caller.branches.update({ site: 'acme', branch: 'f', from: { rev: 'HEAD' } }),
    caller.branches.remove({ site: 'acme', branch: 'f' }),
    caller.branches.update({ site: 'acme', branch: 'f', from: { rev: '--upload-pack=x' }, expect: { selection: null } }),
    caller.branches.update({ site: 'acme', branch: 'f', from: { rev: 'HEAD', code: CD }, expect: { selection: null } }),
    caller.branches.remove({ site: 'acme', branch: 'f', expect: { selection: 'sel_nope' } }),
    caller.code.prepare({ site: 'acme', rev: '-x' }),
    caller.code.release({ site: 'acme', code: 'cd_short', expect: { live: SR('a') } }),
  ]) assert.equal(await invalid(call), 'INVALID_INPUT');
});
