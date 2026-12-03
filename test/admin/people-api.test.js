// Core's people procedures through a REAL `foliwake admin` process
// `/api/rpc/*` with the signed-in account's grant,
// behind the dashboard's session, CSRF and Origin checks.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';

import { AuthStore } from '../../dist/http/auth-store.js';
import { folderSite, request, signIn, startAdmin, tempProject, writeConfig } from './helpers.js';

let project;
let admin;
let auth;

before(async () => {
  project = await tempProject(['alpha']);
  await writeConfig(project.file, { version: 1, listeners: { livePort: 18380, previewPort: 18381 }, sites: [folderSite('alpha')] });
  admin = await startAdmin(project.file);
  await admin.signInLink(); // makes the owner
  auth = await admin.openAuth();
});

after(async () => {
  await admin?.stop();
  if (project) await rm(project.dir, { recursive: true, force: true });
});

const rpcGet = (client, path, input) => client.get(`/api/rpc/${path}${input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`}`);
const rpcPost = (client, path, input) => client.post(`/api/rpc/${path}`, input);
const data = (response) => {
  assert.equal(response.status, 200, response.text);
  return response.json.result.data;
};
const coreCode = (response) => response.json.error.data?.coreError?.code ?? response.json.error.code;

describe('people through the admin', () => {
  test('invite → accept on sign-in → change role → remove, with the account as actor', async () => {
    const owner = await signIn(admin);
    const sent = data(await rpcPost(owner, 'org.invitations.create', { org: 'default', email: 'dev@example.com', value: { role: 'developer', live: false, sites: ['alpha'] } }));
    assert.deepEqual([sent.mailed, new URL(sent.signIn).pathname], [false, '/auth/sign-in'], 'no mail on this server: the address to pass on');
    assert.deepEqual(data(await rpcGet(owner, 'org.invitations.list', { org: 'default' })).map((i) => i.email), ['dev@example.com']);

    // The invited address signs in: the invitation is accepted, and the account enters with its role.
    const dev = await signIn(admin, 'dev@example.com');
    assert.deepEqual([(await dev.get('/api/session')).json.installation, (await dev.get('/api/project')).status], [false, 403]);
    const members = data(await rpcGet(dev, 'org.members.list', { org: 'default' }));
    const devRow = members.find((m) => m.email === 'dev@example.com');
    assert.deepEqual([devRow.role, devRow.sites], ['developer', ['alpha']]);
    assert.equal(coreCode(await rpcGet(dev, 'org.invitations.list', { org: 'default' })), 'ROLE_FORBIDS');

    const changed = data(await rpcPost(owner, 'org.members.update', { org: 'default', account: devRow.account, value: { role: 'admin', live: false, sites: null }, expect: { role: 'developer', live: false, sites: ['alpha'] } }));
    assert.equal(changed.role, 'admin');
    assert.equal(data(await rpcGet(dev, 'org.invitations.list', { org: 'default' })).length, 0, 'the new role counts at once');
    const ownerRow = members.find((m) => m.email === 'owner@example.com');
    const removed = await rpcPost(dev, 'org.members.remove', { org: 'default', account: ownerRow.account, expect: { role: 'admin', live: false, sites: null } });
    assert.equal(removed.status, 200, removed.text);
    const last = await rpcPost(dev, 'org.members.remove', { org: 'default', account: devRow.account, expect: { role: 'admin', live: false, sites: null } });
    assert.deepEqual([last.status, coreCode(last)], [422, 'LAST_ADMIN']);
    const actors = auth.accounts.store.auditLog().filter((e) => e.action.startsWith('membership.')).map((e) => [e.action, e.accountId]);
    assert.deepEqual(actors, [['membership.changed', ownerRow.account], ['membership.removed', devRow.account]]);
    // The owner keeps installation authority (the server's), but is no member any more.
    assert.deepEqual(data(await rpcGet(owner, 'org.list')).map((o) => [o.id, o.membership]), [['default', null]]);
  });

  test('core calls need the session, and writes the CSRF header and the own Origin', async () => {
    const owner = await signIn(admin);
    const anonymous = await request(admin, { path: '/api/rpc/org.list' });
    assert.equal(anonymous.status, 401);
    const noCsrf = await request(admin, { method: 'POST', path: '/api/rpc/account.keys.revokeAll', headers: { Cookie: owner.cookie, Origin: admin.origin }, body: {} });
    assert.deepEqual([noCsrf.status, noCsrf.json.error.code], [403, 'CSRF']);
    const foreign = await request(admin, { method: 'POST', path: '/api/rpc/account.keys.revokeAll', headers: { Cookie: owner.cookie, Origin: 'http://evil.example', 'X-Foliwake-CSRF': owner.csrf }, body: {} });
    assert.equal(foreign.status, 403);
    const asGet = await owner.get(`/api/rpc/account.keys.revokeAll`);
    assert.equal(asGet.status, 405, 'a mutation is never a GET');
  });

  test('core queries need the CSRF header and the own Origin too: a link or another site cannot make one', async () => {
    const owner = await signIn(admin);
    // sources.probe contacts the upstream with the site's stored credentials: a GET-able query.
    const input = encodeURIComponent(JSON.stringify({ site: 'alpha', source: 'content' }));
    const probe = `/api/rpc/sources.probe?input=${input}`;
    const codeOf = (response) => [response.status, response.json?.error?.code];
    const asLink = await request(admin, { path: probe, headers: { Cookie: owner.cookie } });
    assert.deepEqual(codeOf(asLink), [403, 'CSRF'], 'a cross-site link or <img> sends only the cookie');
    const sameSiteScript = { Cookie: owner.cookie, 'Sec-Fetch-Site': 'same-site' };
    const fromSibling = await request(admin, { path: probe, headers: sameSiteScript });
    assert.deepEqual(codeOf(fromSibling), [403, 'CSRF'], 'a live or preview host of the same site');
    const foreign = { Cookie: owner.cookie, Origin: 'http://evil.example', 'X-Foliwake-CSRF': owner.csrf };
    const foreignOrigin = await request(admin, { path: probe, headers: foreign });
    assert.deepEqual(codeOf(foreignOrigin), [403, 'ORIGIN_REJECTED']);
    const crossSite = { Cookie: owner.cookie, 'Sec-Fetch-Site': 'cross-site', 'X-Foliwake-CSRF': owner.csrf };
    const noOrigin = await request(admin, { path: probe, headers: crossSite });
    assert.deepEqual(codeOf(noOrigin), [403, 'ORIGIN_REJECTED']);
    // The dashboard's own query: the CSRF header and a same-origin fetch.
    assert.equal(data(await owner.get(probe)).source, 'content');
    assert.equal(data(await rpcGet(owner, 'account.me')).account.email, 'owner@example.com');
  });

  test('signed-in computers: the account lists and revokes its own CLI keys', async () => {
    const owner = await signIn(admin);
    const me = data(await rpcGet(owner, 'account.me'));
    const keys = new AuthStore(auth.accountsFile);
    for (const host of ['laptop', 'desktop']) {
      const now = Date.now();
      const { deviceCode, userCode } = keys.createDeviceRequest({ client: 'foliwake-cli', host, now, ttlMs: 60_000, intervalS: 5 });
      keys.decide(userCode, now, { approve: me.account.id });
      keys.issueKey(deviceCode, now, () => true);
    }
    keys.close();
    const listed = data(await rpcGet(owner, 'account.keys.list'));
    assert.deepEqual(listed.map((k) => k.name), ['laptop', 'desktop']);
    data(await rpcPost(owner, 'account.keys.revoke', { key: listed[0].id }));
    assert.deepEqual(data(await rpcPost(owner, 'account.keys.revokeAll', null)), { revoked: 1 });
    assert.deepEqual(data(await rpcGet(owner, 'account.keys.list')), []);
  });
});
