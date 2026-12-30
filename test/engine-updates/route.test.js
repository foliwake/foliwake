// `GET /api/engine-updates`: for who manages the installation, and nobody else.
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';

import { startAdminServer } from '../../dist/admin/server.js';
import { openServerAuth } from '../../dist/auth/server-auth.js';
import { OWNER, folderSite, request, signIn, tempProject, writeConfig } from '../admin/helpers.js';

const PATH = '/api/engine-updates';
const VIEW = { status: { state: 'known', asOf: '2027-01-20T00:00:00.000Z' }, notice: null };

describe('the route of newer engines', () => {
  let project;
  const started = [];

  /** An admin server in this process, as a target for `signIn`. */
  async function start(more = {}) {
    const env = { FOLIWAKE_AUTH_SECRET: 's'.repeat(40) };
    let auth;
    const openAuth = async (publicOrigin) => {
      auth = await openServerAuth({ configFile: project.file, publicOrigin, env });
      return auth;
    };
    const server = await startAdminServer({ configFile: project.file, port: 0, history: false, openAuth, ...more });
    started.push(server);
    const { store } = auth.accounts;
    if (store.accountCount() === 0) auth.accounts.bootstrap(OWNER, { installationAdmin: true });
    const signInLink = (email = OWNER) => auth.adapter.issueSignInLink(email, '/');
    return { port: server.port, origin: server.origin, signInLink, store };
  }

  before(async () => {
    project = await tempProject(['alpha']);
    await writeConfig(project.file, { version: 1, sites: [folderSite('alpha')] });
  });
  after(async () => {
    for (const server of started) await server.close();
    await rm(project.dir, { recursive: true, force: true });
  });

  test('the owner reads what the check found; an admin of an organisation and a stranger do not', async () => {
    const admin = await start({ engineUpdates: { view: () => VIEW, stop: () => {} } });
    const owner = await signIn(admin);
    assert.deepEqual((await owner.get(PATH)).json, VIEW);
    assert.equal((await owner.post(PATH, {})).status, 404, 'it is only read');

    admin.store.ensureOrganization('acme-org', 'Acme');
    const account = admin.store.createAccount({ email: 'orga@example.com', installationAdmin: false });
    admin.store.setMembership('acme-org', account.id, { role: 'admin' });
    const other = await (await signIn(admin, 'orga@example.com')).get(PATH);
    assert.deepEqual([other.status, other.json.error.code], [403, 'INSTALLATION_REQUIRED']);
    assert.equal((await request(admin, { path: PATH })).status, 401);
  });

  test('a dashboard that never checks says so', async () => {
    const owner = await signIn(await start());
    assert.deepEqual((await owner.get(PATH)).json, { status: { state: 'none' }, notice: null });
  });
});
