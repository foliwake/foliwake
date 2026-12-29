// `data backup-check` (src/server/backup/remote/check.ts): it tries what a backup needs, writes nothing into the storage
// of a site, and says what it does not know.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';

import { checkBackup } from '../../dist/server/backup/remote/check.js';
import { lockRulesOf } from '../../dist/server/backup/remote/lock-rules.js';
import { instanceFolder } from '../server/instance-folder.js';
import { useStandIn } from './age.js';
import { hurried, messageOf, runCli, settingsText, writeSettings } from './fixture.js';
import { SECRET_KEY, startBucket } from './s3-bucket.js';

const T = { timeout: 60_000 };
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-backup-check-'));

let age;
let s3;
let data;
let recipients;
before(async () => {
  age = useStandIn(tmp);
  recipients = [age.pair(1).recipient, age.pair(2).recipient];
  ({ data } = await instanceFolder(tmp));
});
beforeEach(async () => (s3 = await startBucket()));
afterEach(() => s3.close());
after(() => {
  age.remove();
  rmSync(tmp, { recursive: true, force: true });
});

const settingsWith = (more, keys = recipients) => writeSettings(tmp, settingsText(s3, keys, more));
const check = (more = {}) =>
  checkBackup({ settingsFile: settingsWith({}), dataDir: data, patience: hurried(), ...more });
const textsOf = (findings, kind) => findings.filter((finding) => finding.kind === kind).map(({ text }) => text);

test('good settings: what was tried, what stays in the bucket, what is not known', T, async () => {
  const findings = await check();
  const [object, marker] = s3.keys();
  assert.match(object, /^mytest\/check\/.*\.age$/);
  assert.equal(marker, 'mytest/check/last-check.json');
  assert.equal(s3.keys().length, 2);
  const ok = textsOf(findings, 'ok').join('\n');
  for (const said of [object, marker, 'no storage of this server', 'Recipients: 2']) assert.ok(ok.includes(said), said);
  assert.match(textsOf(findings, 'unknown').join('\n'), /can delete was not tried/);
  assert.equal(s3.count('delete'), 0);
});

test('one recipient alone is warned about', T, async () => {
  const findings = await check({ settingsFile: settingsWith({}, recipients.slice(0, 1)) });
  assert.match(textsOf(findings, 'warning').join('\n'), /only one recipient/);
});

/** The data folder, its new sites stored in `bucket` of the test service. */
async function serverStoringIn(bucket) {
  const server = await instanceFolder(tmp);
  const file = path.join(server.data, 'foliwake.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const keys = { accessKeyEnv: 'FOLIWAKE_STORAGE_ACCESS_KEY_ID', secretKeyEnv: 'FOLIWAKE_STORAGE_SECRET_ACCESS_KEY' };
  config.provisioning.storage = { endpoint: s3.endpoint, region: 'us-east-1', bucket, ...keys, createBucket: false };
  writeFileSync(file, JSON.stringify(config));
  return server.data;
}

test(
  'a bucket that a new site could get is warned about; one of a site is refused, and nothing is written',
  T,
  async () => {
    const dataDir = await serverStoringIn('foliwake-{site}');
    const settingsFile = settingsWith({ BUCKET: 'foliwake-copies' });
    const message = await messageOf(check({ dataDir, settingsFile }));
    assert.match(message, /no such bucket/, 'it is not refused for its name');
    s3.objects.set('site.json', { body: Buffer.from('{}'), etag: '"s"' });
    assert.match(await messageOf(check()), /is the storage of a site/);
    assert.deepEqual(s3.keys(), ['site.json']);
  },
);

test('the storage of the server itself is found in its data folder', T, async () => {
  const { refuseOwnStorage, storageWarnings } = await import('../../dist/server/backup/remote/own-storage.js');
  const { readDefaultStorage } = await import('../../dist/server/backup/server-project.js');
  const own = {
    what: 'the default storage of new sites',
    ...readDefaultStorage(await serverStoringIn('foliwake-{site}')),
  };
  const backup = { endpoint: s3.endpoint, bucket: 'foliwake-copies' };
  assert.equal(storageWarnings(backup, [own]).length, 1);
  assert.equal(storageWarnings({ ...backup, bucket: 'copies' }, [own]).length, 0);
  assert.throws(() => refuseOwnStorage(backup, [{ ...own, bucket: 'foliwake-copies' }]), /is the storage of/);
});

test('a service that takes no uploads in parts, or no conditions, is found out here', T, async () => {
  s3.state.fault = ({ kind }) => (kind === 'create' ? { status: 501, code: 'NotImplemented' } : null);
  assert.match(await messageOf(check()), /could not be uploaded: the service cannot do this/);
  s3.state.fault = ({ kind }) => (kind === 'put' ? { status: 501, code: 'NotImplemented' } : null);
  assert.match(await messageOf(check()), /last-check\.json could not be written: the service cannot do this/);
});

test('the lock of a bucket: seen, not there, or not to be seen', () => {
  const rule = '<DefaultRetention><Mode>COMPLIANCE</Mode><Days>30</Days></DefaultRetention>';
  const on = `<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled>${rule}</ObjectLockConfiguration>`;
  assert.deepEqual(lockRulesOf(200, on), { seen: 'on', rule: 'COMPLIANCE, 30 days' });
  assert.deepEqual(lockRulesOf(200, on.replace(rule, '')), { seen: 'on', rule: null });
  const code = (name) => `<Error><Code>${name}</Code></Error>`;
  assert.deepEqual(lockRulesOf(404, code('ObjectLockConfigurationNotFoundError')), { seen: 'off' });
  assert.deepEqual(lockRulesOf(403, code('AccessDenied')), { seen: 'unknown', why: 'HTTP 403 AccessDenied' });
  assert.deepEqual(lockRulesOf(200, 'no answer of S3'), { seen: 'unknown', why: 'HTTP 200' });
});

test('the command: exit code 1 when a backup would fail, and no secret in what it says', T, async () => {
  const good = await runCli(['data', 'backup-check', '--settings', settingsWith({}), '--data', data, '--json']);
  assert.equal(good.code, 0, good.stderr);
  assert.ok(JSON.parse(good.stdout).findings.length > 5);
  const wrong = settingsWith({ ACCESS_KEY_ID: 'another-key' });
  const bad = await runCli(['data', 'backup-check', '--settings', wrong, '--data', data]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /does not take the key/);
  for (const { stdout, stderr } of [good, bad]) assert.equal(`${stdout}${stderr}`.includes(SECRET_KEY), false);
});

test('without a server here, the comparison is told as not made', T, async () => {
  process.env.FOLIWAKE_DATA_DIR = mkdtempSync(path.join(tmp, 'empty-'));
  try {
    const ran = await runCli(['data', 'backup-check', '--settings', settingsWith({})]);
    assert.equal(ran.code, 0, ran.stderr);
    assert.match(ran.stdout, /unknown +The storages of the sites were not compared/);
  } finally {
    delete process.env.FOLIWAKE_DATA_DIR;
  }
});
