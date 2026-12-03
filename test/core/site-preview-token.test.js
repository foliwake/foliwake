// core sites.previewToken: a site's preview token for its admins, audited without the value.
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
import { createCaller } from '../../dist/core/index.js';
import { derivedPreviewToken, previewTokenOf } from '../../dist/server/one-port/preview-tokens.js';
import { coreErrorOf } from './helpers.js';

async function refusedWith(promise, code) {
  assert.equal((await coreErrorOf(promise)).coreError.code, code);
}

const TOKEN = 'alpha-preview-token-0123456789abcdef';
const SETTINGS = {
  alpha: { id: 'alpha', previewTokenEnv: 'ALPHA_TEST_PREVIEW_TOKEN' },
  beta: { id: 'beta', previewTokenEnv: 'BETA_TEST_PREVIEW_TOKEN' },
  rocket: { id: 'rocket', previewTokenEnv: null },
};
const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
  delete process.env.ALPHA_TEST_PREVIEW_TOKEN;
});

const site = (id, org) => ({ id, org, privateValues: { words: [] } });

async function world({ withPeople = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'foliwake-preview-token-'));
  const file = path.join(dir, 'accounts.sqlite');
  const store = new AccountStore(file);
  const accounts = new Accounts(store);
  store.ensureOrganization('acme', 'Acme');
  const people = openPeople({ accounts, accountsFile: file, mail: memoryMail(), signIn: 'https://x.example/' });
  cleanup.push(async () => {
    people.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const runtime = {
    sites: async () => [site('alpha', 'default'), site('beta', 'default'), site('rocket', 'acme')],
    siteSettings: async (id) => SETTINGS[id],
    logDetail: () => {},
    ...(withPeople ? { people } : {}),
  };
  const grant = (org, role) => ({
    principal: `account:${org}-${role}`,
    installation: false,
    memberships: [{ org, role, live: true, sites: null }],
  });
  const as = (org, role) => createCaller(runtime, { grant: grant(org, role) });
  return { store, runtime, as };
}

process.env.ALPHA_TEST_PREVIEW_TOKEN = TOKEN;

test('a site admin gets the token; the audit names who and which site, never the value', async () => {
  const { store, as } = await world();
  const answer = await as('default', 'admin').sites.previewToken({ site: 'alpha' });
  assert.deepEqual(answer, { site: 'alpha', username: 'preview', token: TOKEN, variable: 'ALPHA_TEST_PREVIEW_TOKEN' });
  const lines = store.auditLog().filter((line) => line.action === 'site.preview_token.shown');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].org, 'default');
  assert.equal(lines[0].accountId, 'default-admin');
  assert.deepEqual(lines[0].details, { site: 'alpha' });
  assert.ok(!JSON.stringify(store.auditLog()).includes(TOKEN), 'the value is not in the audit');
});

test('developers, authors, other organisations and no grant are refused, and nothing is audited', async () => {
  const { store, runtime, as } = await world();
  for (const role of ['developer', 'author']) {
    await refusedWith(as('default', role).sites.previewToken({ site: 'alpha' }), 'ROLE_FORBIDS');
  }
  await refusedWith(as('acme', 'admin').sites.previewToken({ site: 'alpha' }), 'FORBIDDEN');
  await refusedWith(createCaller(runtime, { grant: null }).sites.previewToken({ site: 'alpha' }), 'UNAUTHORIZED');
  assert.equal(store.auditLog().filter((line) => line.action === 'site.preview_token.shown').length, 0);
});

test('no accounts to audit, or no token on this server: refused', async () => {
  const { as } = await world({ withPeople: false });
  await refusedWith(as('default', 'admin').sites.previewToken({ site: 'alpha' }), 'PREVIEW_TOKEN_NO_AUDIT');
  const { as: withPeople } = await world();
  await refusedWith(withPeople('default', 'admin').sites.previewToken({ site: 'beta' }), 'PREVIEW_TOKEN_NOT_SET');
  await refusedWith(withPeople('acme', 'admin').sites.previewToken({ site: 'rocket' }), 'PREVIEW_TOKEN_NOT_SET');
});

test('the token is the one the preview listener accepts: set, or derived for the own name of the site', () => {
  const env = { FOLIWAKE_PREVIEW_SECRET: 'installation-secret', SHOP__PREVIEW_TOKEN: undefined };
  const derived = previewTokenOf({ id: 'shop', previewTokenEnv: 'SHOP__PREVIEW_TOKEN' }, env);
  assert.equal(derived, derivedPreviewToken('installation-secret', 'shop'));
  assert.equal(
    previewTokenOf({ id: 'shop', previewTokenEnv: 'OTHER_TOKEN' }, env),
    null,
    'another name is not derived',
  );
  assert.equal(
    previewTokenOf({ id: 'shop', previewTokenEnv: 'SHOP__PREVIEW_TOKEN' }, { SHOP__PREVIEW_TOKEN: 'set' }),
    'set',
  );
  assert.equal(previewTokenOf({ id: 'shop', previewTokenEnv: null }, env), null);
});
