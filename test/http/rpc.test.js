// Core over HTTP: the account's grant, the same errors as in process, and the remote caller.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { openServerAuth } from '../../dist/auth/server-auth.js';
import { engineRemoteCaller as createRemoteCaller } from '../helpers/engine-caller.js';
import { BUCKET } from '../core/helpers.js';
import { AUTH_ENV, OWNER, keyFor, openApproval, startTestApi } from './helpers.js';

const SR = (c) => `sr_${c.repeat(32)}`;

describe('/api/rpc', () => {
  let t;
  let key;
  before(async () => {
    t = await startTestApi({
      org: 'acme-org',
      setup: (accounts) => {
        accounts.store.ensureOrganization('acme-org', 'Acme');
        accounts.store.setMembership('acme-org', accounts.store.accountByEmail(OWNER).id, { role: 'admin' });
      },
    });
    key = await keyFor(t);
  });
  after(() => t.close());

  test('no bearer: a null grant, and core answers UNAUTHORIZED', async () => {
    const response = await fetch(`${t.base}/api/rpc/whoami`);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.data.coreError.code, 'UNAUTHORIZED');
  });

  test('a bearer the server never issued: TOKEN_INVALID before the router', async () => {
    const response = await fetch(`${t.base}/api/rpc/sites.status?input=${encodeURIComponent('{"site":"acme"}')}`, { headers: { authorization: 'Bearer fwk_forged' } });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.data.coreError.code, 'TOKEN_INVALID');
  });

  test('the remote caller has the CoreCaller shape and answers as core does', async () => {
    const core = createRemoteCaller({ origin: t.base, token: key });
    assert.match((await core.whoami()).principal, /^account:acc_/);
    const status = await core.sites.status({ site: 'acme' });
    assert.equal(status.site, 'acme');
    assert.equal(status.org, 'acme-org');
    assert.doesNotMatch(JSON.stringify(status), new RegExp(BUCKET));
  });

  test('core errors arrive as CoreFailure: invalid input, unknown site', async () => {
    const core = createRemoteCaller({ origin: t.base, token: key });
    const invalid = await core.sites.status({ site: 'acme', extra: 1 }).catch((error) => error);
    assert.equal(invalid.coreError.code, 'INVALID_INPUT');
    const unknown = await core.sites.status({ site: 'nope' }).catch((error) => error);
    assert.equal(unknown.coreError.code, 'SITE_UNKNOWN');
  });

  test('roles and site narrowing hold over HTTP, changed while the key lives', async () => {
    const accounts = t.auth.accounts;
    const dev = accounts.store.createAccount({ email: 'dev@example.com' });
    accounts.store.setMembership('acme-org', dev.id, { role: 'developer' });
    const core = createRemoteCaller({ origin: t.base, token: await keyFor(t, 'dev@example.com') });
    assert.equal((await core.sites.status({ site: 'acme' })).site, 'acme');
    // A write to live: a developer without the live flag is refused before any work (a mutation over HTTP).
    const refused = await core.channels.unpublish({ site: 'acme', pages: ['help'], expect: { live: SR('a') } }).catch((error) => error);
    assert.equal(refused.coreError.code, 'ROLE_FORBIDS');
    accounts.store.setMembership('acme-org', dev.id, { role: 'developer', sites: ['another-site'] });
    assert.equal((await core.sites.status({ site: 'acme' }).catch((error) => error)).coreError.code, 'FORBIDDEN');
    accounts.store.removeMembership('acme-org', dev.id);
    assert.equal((await core.sites.status({ site: 'acme' }).catch((error) => error)).coreError.code, 'FORBIDDEN');
  });

  test('an account of another organisation only: FORBIDDEN', async () => {
    const accounts = t.auth.accounts;
    const outsider = accounts.store.createAccount({ email: 'outsider@example.com' });
    accounts.store.ensureOrganization('other-org', 'Other');
    accounts.store.setMembership('other-org', outsider.id, { role: 'admin' });
    const core = createRemoteCaller({ origin: t.base, token: await keyFor(t, 'outsider@example.com') });
    assert.equal((await core.sites.status({ site: 'acme' }).catch((error) => error)).coreError.code, 'FORBIDDEN');
  });

  test('an unreachable server is SERVER_UNREACHABLE', async () => {
    const failure = await createRemoteCaller({ origin: 'http://127.0.0.1:9', token: key }).whoami().catch((error) => error);
    assert.equal(failure.coreError.code, 'SERVER_UNREACHABLE');
    assert.equal(failure.coreError.category, 'unavailable');
  });

  test('no CORS headers on the RPC answers', async () => {
    const response = await fetch(`${t.base}/api/rpc/whoami`, { headers: { authorization: `Bearer ${key}`, origin: 'https://evil.example' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  });
});

describe('an adapter that did not verify the e-mail', () => {
  let t;
  before(async () => {
    t = await startTestApi({
      openAuth: async (publicOrigin, dir) => {
        const real = await openServerAuth({ configFile: path.join(dir, 'foliwake.config.json'), publicOrigin, env: AUTH_ENV });
        const adapter = { ...real.adapter, identify: async () => ({ provider: 'builtin', subject: 'never-linked', email: OWNER, emailVerified: false }) };
        return { ...real, adapter };
      },
    });
  });
  after(() => t.close());

  test('is not linked to the account with that e-mail: the approval page refuses', async () => {
    const page = await openApproval(t.base, 'anything=1');
    assert.equal(page.status, 403);
    assert.match(page.page, /did not verify/);
  });
});
