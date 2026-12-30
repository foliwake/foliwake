// `data backup-status` (src/server/backup/remote/status.ts): good, or exit code 1 and why; uploaded, read back and
// restored are never mixed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { recordText } from '../../dist/server/backup/remote/record.js';
import { STATE_FILE } from '../../dist/server/backup/remote/state-file.js';
import { backupStatus } from '../../dist/server/backup/remote/status.js';
import { recipientLike } from './age.js';
import { INSTANCE, folderIn, hurried, messageOf, runCli, saidBy, settingsText, writeSettings } from './fixture.js';
import { SECRET_KEY, startBucket } from './s3-bucket.js';

const T = { timeout: 60_000 };
const HOUR = 3_600_000;
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-backup-status-'));
const NOW = Date.parse('2026-01-20T12:00:00.000Z');

let s3;
let stateDir;
let settingsFile;
before(async () => {
  s3 = await startBucket();
  settingsFile = writeSettings(tmp, settingsText(s3, [recipientLike(1)]));
});
beforeEach(() => {
  s3.objects.clear();
  stateDir = folderIn(tmp, 'state');
});
after(async () => {
  await s3.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** `n`: a digit that tells its name from others. */
const copyOf = (hoursAgo, n = 0, now = NOW) => {
  const at = new Date(now - hoursAgo * HOUR).toISOString();
  const object = `${INSTANCE}/daily/2026-01-01T00-00-00-000Z-${String(n).repeat(12)}.tar.gz.age`;
  const engine = { version: '1.0.0', build: null };
  return { at, madeAt: at, object, bytes: 10, sha256: 'a'.repeat(64), engine, image: { ref: null, digest: null } };
};
const recordWith = (more) =>
  recordText({
    version: 1,
    instance: INSTANCE,
    uploaded: null,
    readBack: null,
    rehearsed: null,
    monthly: null,
    ...more,
  });
const writeState = (text) => writeFileSync(path.join(stateDir, STATE_FILE), text);
const status = (more = {}) => backupStatus({ stateDir, patience: hurried(NOW), ...more });
const verdict = async (more) => (await status(more)).verdict;

test('from the state file: good, too old, none, and a time that is not yet', T, async () => {
  assert.equal(await verdict(), 'none');
  writeState(recordWith({ uploaded: copyOf(1) }));
  assert.equal(await verdict(), 'none', 'uploaded alone is no good copy');
  writeState(recordWith({ readBack: copyOf(29) }));
  assert.equal(await verdict(), 'good');
  writeState(recordWith({ readBack: copyOf(31) }));
  assert.equal(await verdict(), 'old');
  assert.equal(await verdict({ maxAgeHours: 48 }), 'good');
  writeState(recordWith({ readBack: copyOf(-1) }));
  assert.equal(await verdict(), 'future');
});

test('a state that cannot be read is an error, not the same as none', T, async () => {
  const good = recordWith({ readBack: copyOf(1) });
  const wrong = {
    damaged: '{ damaged',
    'of a newer version': good.replace('"version": 1', '"version": 2'),
    'with the name of something else': good.replace('/daily/', '/other/'),
  };
  for (const [what, text] of Object.entries(wrong)) {
    writeState(text);
    const ran = await runCli(['data', 'backup-status', '--state', stateDir]);
    assert.equal(ran.code, 1, what);
    assert.match(saidBy(ran), /cannot be read: it is damaged/, what);
  }
  // More than can be read at once: only its size is looked at. The file has holes and takes no room.
  truncateSync(path.join(stateDir, STATE_FILE), 3 * 2 ** 30);
  assert.match(await messageOf(status()), /cannot be read: it is damaged/);
});

test('the age is that of the archive, not of the upload', T, async () => {
  writeState(recordWith({ readBack: { ...copyOf(1), madeAt: copyOf(100).madeAt } }));
  const { verdict: found, ageHours } = await status();
  assert.deepEqual([found, ageHours], ['old', 100]);
});

test('from the bucket: a copy that is gone, or is another file, is not good', T, async () => {
  const fromBucket = { stateDir: null, settingsFile };
  const copy = copyOf(1);
  assert.equal(await verdict(fromBucket), 'none');
  s3.objects.set(`${INSTANCE}/last-good.json`, { body: Buffer.from(recordWith({ readBack: copy })), etag: '"r"' });
  assert.equal(await verdict(fromBucket), 'gone');
  s3.objects.set(copy.object, { body: Buffer.alloc(9), etag: '"c"' });
  assert.equal(await verdict(fromBucket), 'gone');
  s3.objects.set(copy.object, { body: Buffer.alloc(10), etag: '"c"' });
  assert.equal(await verdict(fromBucket), 'good');
});

test('a bucket that does not answer is an error, not an old copy', T, async () => {
  s3.state.fault = () => 'drop';
  try {
    assert.match(await messageOf(status({ stateDir: null, settingsFile })), /could not be read: the service cannot be/);
  } finally {
    s3.state.fault = () => null;
  }
});

test('the command: its exit code, its words and --json, without a secret', T, async () => {
  const now = Date.now();
  writeState(recordWith({ readBack: copyOf(1, 1, now), uploaded: copyOf(0, 2, now) }));
  const good = await runCli(['data', 'backup-status', '--state', stateDir]);
  assert.equal(good.code, 0, good.stderr);
  assert.match(good.stdout, /^Good: mytest\/daily\/.*-1{12}\..*\(1 hours ago\)/);
  assert.match(good.stdout, /uploaded: .*-2{12}\./);
  assert.match(good.stdout, /restored in a rehearsal: +never/);
  const none = await runCli(['data', 'backup-status', '--settings', settingsFile, '--json']);
  assert.equal(none.code, 1);
  assert.equal(JSON.parse(none.stdout).verdict, 'none');
  assert.match(JSON.parse(none.stdout).warnings.join(), /^NO GOOD COPY/);
  const goodJson = await runCli(['data', 'backup-status', '--state', stateDir, '--json']);
  assert.deepEqual(JSON.parse(goodJson.stdout).warnings, []);
  assert.equal(`${none.stdout}${none.stderr}`.includes(SECRET_KEY), false);
});
