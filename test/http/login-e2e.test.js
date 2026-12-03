// End to end on 127.0.0.1: an API listener with a real site configuration, the
// real CLI signing in through the device flow (approved as a browser would),
// read commands against the server, and logout revoking the token.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { openServerAuth } from '../../dist/auth/server-auth.js';
import { startApiServer } from '../../dist/http/server.js';
import { SKIP_STORE, createAcceptanceEnv } from '../acceptance/helpers.js';
import { PROJECT_ROOT } from '../integration/helpers.js';
import { AUTH_ENV, OWNER, decideInBrowser } from './helpers.js';
import { CLI_BIN, cliModule } from '../helpers/cli-package.js';

// The open CLI (@foliwake/cli, as installed) against this engine's server: the server's contract test.
const CLI = CLI_BIN;
const ENGINE_CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');

describe('foliwake login, read commands on a server, logout', { timeout: 120_000, skip: SKIP_STORE }, () => {
  let acc;
  let api;
  let base;
  let server;
  let ownerId;
  let clientEnv;
  let authorCwd;

  // The author's computer: no project configuration (its own folder, without foliwake.config.json,
  // which a command would otherwise use), sign-ins in a directory of its own.
  const run = (args, { onStderr, bin = CLI } = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [bin, ...args], { cwd: authorCwd, env: clientEnv });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        onStderr?.(stderr);
      });
      child.on('exit', (code) => resolve({ code, stdout, stderr }));
    });

  before(async () => {
    acc = await createAcceptanceEnv();
    assert.equal((await acc.cli('code', 'prepare')).code, 0, 'the site has a live release');
    const runtime = createCliRuntime({ configFile: acc.env.FOLIWAKE_CONFIG, contentFolder: null, debug: false });
    // The owner of the server: admin of the default organisation, which the test site belongs to.
    api = await startApiServer({
      runtime,
      port: 0,
      deviceFlow: { intervalS: 1 },
      openAuth: async (publicOrigin) => {
        server = await openServerAuth({ configFile: acc.env.FOLIWAKE_CONFIG, publicOrigin, env: AUTH_ENV });
        server.accounts.bootstrap(OWNER, { installationAdmin: false });
        return server;
      },
    });
    base = api.publicOrigin;
    ownerId = server.accounts.store.accountByEmail(OWNER).id;
    authorCwd = path.join(acc.workspace.cwd, 'author-computer');
    await mkdir(authorCwd);
    clientEnv = { ...acc.env, FOLIWAKE_CONFIG_DIR: path.join(acc.workspace.cwd, 'author-config') };
    delete clientEnv.FOLIWAKE_CONFIG;
  });
  after(async () => {
    await api?.close();
    await acc?.dispose();
  });

  test('a read command before signing in is UNAUTHORIZED, with the hint to sign in', async () => {
    const result = await run(['whoami', '--server', base]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /UNAUTHORIZED/);
    assert.match(result.stderr, new RegExp(`foliwake login ${base}`));
  });

  test('login: code on stderr, approval in the browser, token stored, the server becomes the default', async () => {
    let approving = null;
    const login = await run(['login', base, '--insecure-storage', '--no-browser', '--json'], {
      onStderr: (stderr) => {
        const code = /one-time code: (\S+)/.exec(stderr)?.[1];
        if (code && !approving) approving = decideInBrowser({ base, auth: server }, code);
      },
    });
    await approving;
    assert.equal(login.code, 0, login.stderr);
    assert.deepEqual(JSON.parse(login.stdout), { server: base, principal: `account:${ownerId}`, installation: false, memberships: [{ org: 'default', role: 'admin', live: false, sites: null }], store: 'file', default: true });
    const credentials = path.join(clientEnv.FOLIWAKE_CONFIG_DIR, 'credentials.json');
    assert.equal((await stat(credentials)).mode & 0o777, 0o600);
    const token = JSON.parse(await readFile(credentials, 'utf8'))[base];
    assert.match(token, /^fwk_/);
    const profiles = await readFile(path.join(clientEnv.FOLIWAKE_CONFIG_DIR, 'servers.json'), 'utf8');
    assert.equal(JSON.parse(profiles).default, base);
    assert.equal(JSON.parse(profiles).servers[base].email, OWNER, 'the account e-mail the server sent with the token, for the server list of create');
    assert.doesNotMatch(profiles, new RegExp(token));
  });

  test('whoami, site list and site status go to the default server', async () => {
    const whoami = await run(['whoami', '--json']);
    assert.equal(whoami.code, 0, whoami.stderr);
    assert.deepEqual(JSON.parse(whoami.stdout), { server: base, principal: `account:${ownerId}`, installation: false, memberships: [{ org: 'default', role: 'admin', live: false, sites: null }] });
    assert.match((await run(['whoami'])).stdout, new RegExp(`^Server +${base}$`, 'm'));

    const list = await run(['site', 'list', '--json']);
    assert.equal(list.code, 0, list.stderr);
    assert.deepEqual(JSON.parse(list.stdout).sites.map((site) => site.id), ['local']);

    const status = await run(['site', 'status', '--json']);
    assert.equal(status.code, 0, status.stderr);
    const answer = JSON.parse(status.stdout);
    assert.equal(answer.site, 'local');
    assert.equal(answer.live.generation, 1);
    assert.doesNotMatch(status.stdout, new RegExp(acc.config.store.bucket));
    assert.match((await run(['site', 'status'])).stdout, /^Live +release 1 /m);

    const unknown = await run(['site', 'status', '--site', 'nope', '--json']);
    assert.equal(unknown.code, 1);
    assert.equal(JSON.parse(unknown.stdout).error.code, 'SITE_UNKNOWN');
  });

  test('--server with --config is refused; --content does not travel', async () => {
    assert.equal((await run(['site', 'list', '--server', base, '--config', 'x.json'])).code, 2);
    assert.equal((await run(['page', 'check', '--server', base, '--content', 'content'])).code, 2);
  });

  const loginOnce = async () => {
    let approving = null;
    const login = await run(['login', base, '--insecure-storage', '--no-browser', '--json'], {
      onStderr: (stderr) => {
        const code = /one-time code: (\S+)/.exec(stderr)?.[1];
        if (code && !approving) approving = decideInBrowser({ base, auth: server }, code);
      },
    });
    await approving;
    assert.equal(login.code, 0, login.stderr);
  };
  const storedTokenOf = async () => JSON.parse(await readFile(path.join(clientEnv.FOLIWAKE_CONFIG_DIR, 'credentials.json'), 'utf8'))[base];

  test('signing in again revokes the token it replaces', async () => {
    const first = await storedTokenOf();
    await loginOnce();
    const second = await storedTokenOf();
    assert.notEqual(second, first);
    const refused = await fetch(`${base}/api/rpc/whoami`, { headers: { authorization: `Bearer ${first}` } });
    assert.equal((await refused.json()).error.data.coreError.code, 'TOKEN_INVALID');
  });

  test('logout revokes the token on the server and forgets it here', async () => {
    const token = JSON.parse(await readFile(path.join(clientEnv.FOLIWAKE_CONFIG_DIR, 'credentials.json'), 'utf8'))[base];
    const logout = await run(['logout', '--json']);
    assert.equal(logout.code, 0, logout.stderr);
    assert.deepEqual(JSON.parse(logout.stdout), { server: base, revoked: true });
    const refused = await fetch(`${base}/api/rpc/whoami`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await refused.json()).error.data.coreError.code, 'TOKEN_INVALID');
    assert.equal(JSON.parse(await readFile(path.join(clientEnv.FOLIWAKE_CONFIG_DIR, 'servers.json'), 'utf8')).default, null);
    assert.equal((await run(['logout'])).code, 1, 'nothing left to sign out of');
  });

  test('when the server cannot revoke, logout keeps the token and fails, unless --forget-only', async () => {
    const offline = 'http://127.0.0.1:9';
    const env = { FOLIWAKE_CONFIG_DIR: clientEnv.FOLIWAKE_CONFIG_DIR };
    const { saveSignIn } = await cliModule('remote/session.js');
    const { credentialStore } = await cliModule('remote/credentials.js');
    const grant = { principal: 'account:acc_offline', installation: false, memberships: [] };
    saveSignIn({ origin: offline, token: 'fwk_offline', grant, store: credentialStore('file', env) }, env);
    const kept = await run(['logout', offline]);
    assert.equal(kept.code, 1);
    assert.match(kept.stderr, /could not revoke the token, so it is kept here/);
    assert.equal(JSON.parse(await readFile(path.join(clientEnv.FOLIWAKE_CONFIG_DIR, 'credentials.json'), 'utf8'))[offline], 'fwk_offline');
    const forgotten = await run(['logout', offline, '--forget-only', '--json']);
    assert.equal(forgotten.code, 0, forgotten.stderr);
    assert.deepEqual(JSON.parse(forgotten.stdout), { server: offline, revoked: false });
    assert.equal(JSON.parse(await readFile(path.join(clientEnv.FOLIWAKE_CONFIG_DIR, 'credentials.json'), 'utf8'))[offline], undefined);
  });

  test('signed out of every server, the engine is local again; the open CLI alone names no server', async () => {
    const alone = await run(['whoami']);
    assert.equal(alone.code, 2, alone.stderr);
    assert.match(alone.stderr, /No Foliwake server is named/);
    const result = await run(['whoami', '--json'], { bin: ENGINE_CLI });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { server: null, principal: 'operator:cli', installation: true, memberships: [] });
  });
});
