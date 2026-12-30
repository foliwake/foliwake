// `foliwake server` as a real process on a temporary data folder: the owner's flow end to end
// (first start → sign-in link → dashboard → `foliwake login` → a site live and in preview on one
// port → restart keeps everything). The same flow runs against the Docker image in
// deploy/docker/smoke-test.mjs.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertSharedLargeChecks } from './one-port-checks.js';
import {
  assertDashboard,
  assertCiKey,
  assertDashboardCore,
  assertDashboardLinks,
  assertHistory,
  assertIntegration,
  CONNECTIONS,
  INTEGRATION_ENV,
  assertLive,
  assertPreview,
  assertRemoteSiteStatus,
  assertRestart,
  assertRpcSplit,
  cliLogin,
  createSiteWithCli,
  dashboardHeaders,
  publishFromProject,
  signInWithLink,
  assertSharedFilesLimit,
  tokenOf,
  waitReady,
} from './one-port-flow.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(REPO, 'src/cli/foliwake.js');

const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

describe('foliwake server: one port, first start, restart', () => {
  let dir;
  let data;
  let port;
  let child = null;
  let output = '';
  let session;
  let client = null;
  const env = () => {
    const out = {
      ...process.env,
      NODE_NO_WARNINGS: '1',
      FOLIWAKE_DATA_DIR: data,
      FOLIWAKE_PORT: String(port),
      FOLIWAKE_OWNER_EMAIL: 'owner@example.com',
      ...INTEGRATION_ENV,
    };
    for (const name of ['FOLIWAKE_CONFIG', 'FOLIWAKE_PUBLIC_ORIGIN', 'FOLIWAKE_PREVIEW_TOKEN', 'FOLIWAKE_PREVIEW_SECRET', 'MYTEST__PREVIEW_TOKEN', 'FOLIWAKE_STORAGE_ENDPOINT', 'FOLIWAKE_AUTH_SECRET']) delete out[name];
    return out;
  };
  const start = () => {
    child = spawn(process.execPath, [CLI, 'server'], { env: env() });
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
  };
  const stop = async () => {
    if (!child) return;
    const exited = new Promise((resolve) => child.on('exit', resolve));
    child.kill('SIGTERM');
    await exited;
    child = null;
  };
  const target = {
    ownerEmail: 'owner@example.com',
    homeText: /<h1>Your Foliwake site is running<\/h1>/,
    get origin() {
      return `http://localhost:${port}`;
    },
    get port() {
      return port;
    },
    logs: async () => output,
    shell: (script) =>
      new Promise((resolve, reject) => {
        // `foliwake` as the image's wrapper runs it: the server's data folder and generated settings.
        const bin = path.join(dir, 'bin');
        const shell = spawn('sh', ['-c', `mkdir -p "${bin}" && printf '#!/bin/sh\\nexec "%s" "%s" "$@"\\n' "${process.execPath}" "${CLI}" > "${bin}/foliwake" && chmod +x "${bin}/foliwake" && set -a && . "$DATA/foliwake.env" && set +a && ${script}`], {
          env: { ...env(), DATA: data, FOLIWAKE_CONFIG: path.join(data, 'foliwake.config.json'), PATH: `${bin}:${process.env.PATH}` },
        });
        let text = '';
        shell.stdout.on('data', (d) => (text += d));
        shell.stderr.on('data', (d) => (text += d));
        shell.on('exit', (code) => (code === 0 ? resolve(text) : reject(new Error(`shell exited ${code}:\n${text}`))));
      }),
    restart: async () => {
      await stop();
      start();
    },
  };

  before(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-one-port-'));
    data = path.join(dir, 'data');
    port = await freePort();
    start();
  });
  after(async () => {
    client?.close();
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('first start: private data folder, generated secrets, owner link; dashboard and session', async () => {
    const startLog = await waitReady(target);
    assert.match(startLog, new RegExp(`^http://localhost:${port}/`));
    assert.equal(statSync(data).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(data, 'foliwake.env')).mode & 0o777, 0o600);
    session = await signInWithLink(target, startLog);
    await assertDashboard(target, session);
    await assertDashboardCore(target, session);
  });

  test('foliwake login against the server (device code approved by the signed-in owner)', async () => {
    client = await cliLogin(target, session);
    assert.match(client.whoami, /Server\s+http:\/\/localhost:/);
  });

  test('foliwake create mytest --create-site: a site on the default storage, live on *.live.localhost:<port> without a restart; preview by hand-over', async () => {
    await createSiteWithCli(client);
    await publishFromProject(client);
    await assertLive(target);
    await assertPreview(target, session);
    await assertDashboardLinks(target, session);
  });

  test('one address: `site status --server`; Bearer /api/rpc to the API, the cookie to the dashboard', async () => {
    await assertRemoteSiteStatus(client, target);
    await assertRpcSplit(target, session, tokenOf(client, target.origin));
  });

  test('website history on the one port: a signed-in admin opens a past release', async () => {
    await assertHistory(target, session);
  });

  test('a CI key: deploys code with FOLIWAKE_SERVER + FOLIWAKE_TOKEN, nothing else; revocable', async () => {
    const { key, id } = await assertCiKey(client, target);
    const db = new DatabaseSync(path.join(data, '.foliwake.config.json.auth', 'accounts.sqlite'), { readOnly: true });
    try {
      const stored = JSON.stringify(db.prepare('SELECT * FROM ci_keys').all());
      assert.ok(stored.includes(id) && !stored.includes(key.slice(5)), 'only a hash of the key is kept');
      const rows = db.prepare("SELECT action FROM audit WHERE action LIKE 'ci_key.%'").all();
      const actions = rows.map((row) => row.action);
      assert.deepEqual(actions, ['ci_key.created', 'ci_key.revoked']);
    } finally {
      db.close();
    }
  });

  // Before the restart, which gives the account new limits: the last test counts its requests.
  test('a check of a large file is one for the dashboard and the API', async () => {
    await assertSharedLargeChecks({
      origin: target.origin,
      configFile: path.join(data, 'foliwake.config.json'),
      api: { authorization: `Bearer ${tokenOf(client, target.origin)}` },
      dashboard: await dashboardHeaders(target, session),
    });
  });

  test('restart: same data, no new owner link, session and site kept', async () => {
    await assertRestart(target, session);
  });

  test('a connections file in the data folder: the Drupal editor integration on review.localhost:<port>', async () => {
    const before = await waitReady(target, 2);
    assert.doesNotMatch(before, /Drupal editor integration/, 'no file, no integration');
    writeFileSync(path.join(data, 'foliwake.connections.json'), JSON.stringify(CONNECTIONS));
    await target.restart();
    const startLog = await waitReady(target, 3);
    const review = `http://review\\.localhost:${port}/review`;
    assert.match(startLog, new RegExp(`Drupal editor integration: mytest · API and review at ${review}`));
    await assertIntegration(target);
  });

  // Last: it uses up the account's files requests of this minute.
  test('one account has one files limit, by its key and by its dashboard session', async () => {
    await assertSharedFilesLimit(target, session, tokenOf(client, target.origin));
  });
});
