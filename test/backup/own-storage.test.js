// No copy goes into the storage of a site (src/server/backup/remote/own-storage.ts), whichever server the site is of
// and whatever the archive knows: `data backup-send` and `data backup-check` look for what every such storage has.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';

import { sendBackup } from '../../dist/server/backup/remote/send.js';
import { useStandIn } from './age.js';
import { hurried, makeArchive, messageOf, runCli, saidBy, settingsText, writeSettings } from './fixture.js';
import { startBucket } from './s3-bucket.js';

const T = { timeout: 120_000 };
const MARKERS = ['site.json', 'refs/live.json'];
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-backup-own-'));

let age;
let archive;
let s3;
let commands;
before(async () => {
  age = useStandIn(tmp);
  archive = await makeArchive(tmp);
});
beforeEach(async () => {
  s3 = await startBucket();
  const settings = ['--settings', writeSettings(tmp, settingsText(s3, [age.pair(1).recipient]))];
  commands = {
    'backup-send': ['--from', archive.file, ...settings],
    'backup-check': ['--data', archive.data, ...settings],
  };
});
afterEach(() => s3.close());
after(() => {
  age.remove();
  rmSync(tmp, { recursive: true, force: true });
});

const run = (command) => runCli(['data', command, ...commands[command]]);
const forbidden = { status: 403, code: 'AccessDenied' };
/** `prefix`: what a list asks for. */
const isOutside = ({ key, prefix }) => !(prefix ?? key).startsWith('mytest/');
/** The rights of a key: all; of its own folder, with the list of the whole bucket; of its own folder alone. */
const RIGHTS = {
  all: () => null,
  'its folder, and the whole list': (call) => (call.kind === 'get' && isOutside(call) ? forbidden : null),
};
const OWN_FOLDER_ALONE = (call) => (['get', 'list'].includes(call.kind) && isOutside(call) ? forbidden : null);

test('each command refuses a bucket with either sign of a site, and writes nothing', T, async () => {
  for (const marker of MARKERS) {
    s3.objects.clear();
    s3.objects.set(marker, { body: Buffer.from('{}'), etag: '"s"' });
    for (const command of Object.keys(commands)) {
      for (const [rights, fault] of Object.entries(RIGHTS)) {
        s3.state.fault = fault;
        const ran = await run(command);
        const what = `${command}, ${marker}, ${rights}: ${ran.stderr}`;
        assert.equal(ran.code, 1, what);
        assert.ok(saidBy(ran).includes(`is the storage of a site (it has ${marker})`), what);
      }
    }
    assert.deepEqual(s3.keys(), [marker]);
  }
});

test('a key that may not look: both say so, and the copy is sent', T, async () => {
  s3.state.fault = OWN_FOLDER_ALONE;
  s3.state.lock = { status: 403, body: '' };
  const checked = await run('backup-check');
  assert.equal(checked.code, 0, checked.stderr);
  assert.match(checked.stdout, /unknown +This key may not look whether the bucket is the storage of a site/);
  assert.doesNotMatch(checked.stdout, /has none of what the storage/);
  const sent = await run('backup-send');
  assert.equal(sent.code, 0, sent.stderr);
  assert.match(saidBy(sent), /This key may not look whether the bucket is the storage of a site/);
  for (const command of Object.keys(commands)) {
    const ran = await runCli(['data', command, ...commands[command], '--json']);
    assert.equal(ran.code, 0, ran.stderr);
    const { warnings } = JSON.parse(ran.stdout);
    assert.ok(
      warnings.some((line) => line.startsWith('This key may not look')),
      `${command}: ${warnings}`,
    );
  }
});

/** What is no valid list, though a key that is refused the signs themselves got it for an answer. */
const NO_LISTS = {
  'a missing place': { status: 404, code: 'NoSuchBucket' },
  'an error of the service': { status: 503, code: 'SlowDown' },
  'another redirect or page': { status: 200, body: '<html>Welcome</html>' },
  nothing: { status: 200, body: '' },
  'an error after 200': { status: 200, body: '<Error><Code>InternalError</Code></Error>' },
  'a list that breaks off': { status: 200, body: '<ListBucketResult><Contents><Key>site.js' },
  'an object that is not whole': { status: 200, body: '<ListBucketResult><Contents><Key>a</Key></ListBucketResult>' },
  'an object without a name': { status: 200, body: '<ListBucketResult><Contents></Contents></ListBucketResult>' },
  'more, and no way to it': {
    status: 200,
    body: '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>',
  },
};

test('no answer, or one that is no valid list, is no right missing and no clearance: nothing is sent', T, async () => {
  // The command waits between its tries, so the function is called.
  const [, from, , settingsFile] = commands['backup-send'];
  const messageNow = () => messageOf(sendBackup({ archive: from, settingsFile, patience: hurried() }));
  const unknown = /It is not known whether the bucket has site\.json: the service/;
  s3.state.fault = (call) => (isOutside(call) ? { status: 503, code: 'SlowDown' } : null);
  assert.match(await messageNow(), unknown);
  for (const [what, answer] of Object.entries(NO_LISTS)) {
    s3.state.fault = (call) => {
      if (!isOutside(call)) return null;
      return call.kind === 'list' ? answer : forbidden;
    };
    assert.match((await messageNow()) ?? 'sent', unknown, what);
  }
  assert.deepEqual(s3.keys(), []);
});
