// core credentials.list / set / remove: who may, what an answer holds (never a value), and the
// refusals. The runtime's resolver stores into a temporary folder.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { credentialProviderFor } from '../../dist/credentials/provider.js';
import { asRole, coreErrorOf, memberOf } from '../core/helpers.js';

const SECRET = 'token-value-that-must-never-show-0123';
const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

function serviceAccountKey(email = 'reader@acme-docs.iam.gserviceaccount.com') {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return JSON.stringify({
    type: 'service_account',
    project_id: 'acme-docs',
    private_key_id: 'abc123',
    private_key: pem,
    client_email: email,
  });
}

const driveSource = (id, name) => ({ id, plugin: 'google-drive-markdown', credentials: { serviceAccountKey: name } });

/** Two sites of two organisations; each uses one credential name. */
async function runtimeWithSites() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-core-credentials-'));
  dirs.push(dir);
  const details = [];
  const env = {};
  const settings = {
    acme: { id: 'acme', sources: [driveSource('lessons', 'ACME_DRIVE_KEY')] },
    beta: { id: 'beta', sources: [driveSource('docs', 'BETA_DRIVE_KEY')] },
  };
  const runtime = {
    logDetail: (detail) => details.push(detail),
    sites: async () => [
      { id: 'acme', org: 'acme', privateValues: { words: [] } },
      { id: 'beta', org: 'beta', privateValues: { words: [] } },
    ],
    siteSettings: async (id) => settings[id],
    credentials: credentialProviderFor(env, { dir: path.join(dir, 'credentials') }),
  };
  return { runtime, details, env, settings };
}

const owner = (runtime) => createOperatorCaller(runtime);

test('set: the installation stores a value; the answer never holds it; the next resolve sees it', async () => {
  const { runtime, details } = await runtimeWithSites();
  const answer = await owner(runtime).credentials.set({ name: 'ACME_DRIVE_KEY', value: SECRET });
  assert.deepEqual(Object.keys(answer).sort(), ['name', 'serviceAccount', 'shadowedByEnv', 'updatedAt']);
  assert.equal(answer.serviceAccount, null);
  assert.equal(answer.shadowedByEnv, false);
  assert.equal(await runtime.credentials.resolve({ site: 'acme', name: 'ACME_DRIVE_KEY' }), SECRET);
  const list = await owner(runtime).credentials.list({});
  assert.ok(!JSON.stringify([answer, list, details]).includes(SECRET));
});

test('set: a Google service-account key is checked; its e-mail and project are answered, never the key', async () => {
  const { runtime } = await runtimeWithSites();
  const key = serviceAccountKey();
  const answer = await owner(runtime).credentials.set({ name: 'ACME_DRIVE_KEY', value: key });
  assert.deepEqual(answer.serviceAccount, {
    clientEmail: 'reader@acme-docs.iam.gserviceaccount.com',
    projectId: 'acme-docs',
  });
  assert.ok(!JSON.stringify(answer).includes('PRIVATE KEY') && !JSON.stringify(answer).includes('abc123'));
  const broken = JSON.stringify({
    ...JSON.parse(key),
    private_key: `-----BEGIN PRIVATE KEY-----\n${SECRET}\n-----END PRIVATE KEY-----\n`,
  });
  const failure = await coreErrorOf(owner(runtime).credentials.set({ name: 'ACME_DRIVE_KEY', value: broken }));
  assert.equal(failure.coreError.code, 'CREDENTIAL_KEY_INVALID');
  assert.ok(!JSON.stringify(failure.coreError).includes(SECRET));
  const missingEmail = JSON.stringify({ type: 'service_account', private_key: SECRET });
  const second = await coreErrorOf(owner(runtime).credentials.set({ name: 'ACME_DRIVE_KEY', value: missingEmail }));
  assert.equal(second.coreError.code, 'CREDENTIAL_KEY_INVALID');
  assert.ok(!JSON.stringify(second.coreError).includes(SECRET));
});

test('set and remove: installation only; a site admin is INSTALLATION_REQUIRED; no grant is UNAUTHORIZED', async () => {
  const { runtime } = await runtimeWithSites();
  const admin = createCaller(runtime, { grant: memberOf('acme') });
  for (const call of [
    admin.credentials.set({ name: 'ACME_DRIVE_KEY', value: SECRET }),
    admin.credentials.remove({ name: 'ACME_DRIVE_KEY' }),
  ]) {
    const failure = await coreErrorOf(call);
    assert.deepEqual([failure.coreError.code, failure.code], ['INSTALLATION_REQUIRED', 'FORBIDDEN']);
    assert.ok(!JSON.stringify(failure.coreError).includes(SECRET));
  }
  const anonymous = createCaller(runtime, { grant: null });
  assert.equal(
    (await coreErrorOf(anonymous.credentials.set({ name: 'ACME_DRIVE_KEY', value: SECRET }))).code,
    'UNAUTHORIZED',
  );
  assert.equal(await runtime.credentials.resolve({ site: 'acme', name: 'ACME_DRIVE_KEY' }), null, 'nothing was stored');
});

test('set: names a source could not reference are refused (system and Foliwake variables)', async () => {
  const { runtime } = await runtimeWithSites();
  for (const name of ['PATH', 'GIT_ASKPASS', 'FOLIWAKE_TOKEN']) {
    const failure = await coreErrorOf(owner(runtime).credentials.set({ name, value: SECRET }));
    assert.equal(failure.coreError.code, 'CREDENTIAL_NAME_INVALID', name);
  }
  assert.equal(
    (await coreErrorOf(owner(runtime).credentials.set({ name: 'lower', value: SECRET }))).code,
    'BAD_REQUEST',
  );
  const answer = await owner(runtime).credentials.set({ name: 'FOLIWAKE_GOOGLE_SA_KEY', value: SECRET });
  assert.equal(answer.name, 'FOLIWAKE_GOOGLE_SA_KEY', 'the default Drive key name is allowed');
});

test('list: a site admin sees only the names their sites use; another organisation’s site is FORBIDDEN', async () => {
  const { runtime } = await runtimeWithSites();
  await owner(runtime).credentials.set({ name: 'ACME_DRIVE_KEY', value: SECRET });
  await owner(runtime).credentials.set({ name: 'UNUSED_KEY', value: SECRET });
  const acmeAdmin = createCaller(runtime, { grant: memberOf('acme') });
  const mine = await acmeAdmin.credentials.list({});
  assert.deepEqual(
    mine.credentials.map((c) => [c.name, c.set, c.source]),
    [['ACME_DRIVE_KEY', true, 'file']],
  );
  assert.deepEqual(mine.credentials[0].usedBy, [{ site: 'acme', source: 'lessons', field: 'serviceAccountKey' }]);
  assert.equal((await coreErrorOf(acmeAdmin.credentials.list({ site: 'beta' }))).code, 'FORBIDDEN');
  const author = createCaller(runtime, { grant: asRole('acme', 'author') });
  assert.equal((await coreErrorOf(author.credentials.list({ site: 'acme' }))).coreError.code, 'ROLE_FORBIDS');
  assert.deepEqual((await author.credentials.list({})).credentials, [], 'an author administers no site');
  const all = await owner(runtime).credentials.list({});
  assert.deepEqual(
    all.credentials.map((c) => [c.name, c.set]),
    [
      ['ACME_DRIVE_KEY', true],
      ['BETA_DRIVE_KEY', false],
      ['UNUSED_KEY', true],
    ],
  );
  assert.ok(!JSON.stringify(all).includes(SECRET));
});

test('the environment wins: set says so; list shows env as the source', async () => {
  const { runtime, env } = await runtimeWithSites();
  env.ACME_DRIVE_KEY = 'environment-value-0123456789';
  const answer = await owner(runtime).credentials.set({ name: 'ACME_DRIVE_KEY', value: SECRET });
  assert.equal(answer.shadowedByEnv, true);
  const entry = (await owner(runtime).credentials.list({ site: 'acme' })).credentials[0];
  assert.deepEqual([entry.set, entry.source], [true, 'env']);
  assert.ok(!JSON.stringify(entry).includes('environment-value'));
});

test('remove: refused while a source uses the name; idempotent once it does not', async () => {
  const { runtime, settings } = await runtimeWithSites();
  await owner(runtime).credentials.set({ name: 'ACME_DRIVE_KEY', value: SECRET });
  const failure = await coreErrorOf(owner(runtime).credentials.remove({ name: 'ACME_DRIVE_KEY' }));
  assert.deepEqual([failure.coreError.code, failure.code], ['CREDENTIAL_IN_USE', 'CONFLICT']);
  assert.equal(await runtime.credentials.resolve({ site: 'acme', name: 'ACME_DRIVE_KEY' }), SECRET, 'still stored');
  settings.acme.sources = [];
  assert.deepEqual(await owner(runtime).credentials.remove({ name: 'ACME_DRIVE_KEY' }), {
    name: 'ACME_DRIVE_KEY',
    removed: true,
    stillSetByEnv: false,
  });
  assert.deepEqual(await owner(runtime).credentials.remove({ name: 'ACME_DRIVE_KEY' }), {
    name: 'ACME_DRIVE_KEY',
    removed: false,
    stillSetByEnv: false,
  });
});
