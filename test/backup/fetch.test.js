// `data backup-fetch` (src/server/backup/remote/fetch.ts): a copy comes back as the file that was sent, private, whole or
// not at all; the private key is read by `age` alone. With the real `age` where it is installed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

import { fetchBackup } from '../../dist/server/backup/remote/fetch.js';
import { sendBackup } from '../../dist/server/backup/remote/send.js';
import { restoreDataDir } from '../../dist/server/data-backup.js';
import { withFileLock } from '../../dist/shared/file-lock.js';
import { useAge } from './age.js';
import { INSTANCE, folderIn, hurried, makeArchive, messageOf, runCli, settingsText, writeSettings } from './fixture.js';
import { SECRET_KEY, startBucket } from './s3-bucket.js';

const T = { timeout: 120_000 };
const RECORD = 'mytest/last-good.json';
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-backup-fetch-'));

let age;
let archive;
let s3;
let mine;
let other;
let settingsFile;
let copy;
let out;

before(async () => {
  age = useAge(tmp);
  [mine, other] = [age.pair(1), age.pair(2)];
  archive = await makeArchive(tmp, { size: 3_000_000 });
});
beforeEach(async () => {
  s3 = await startBucket();
  settingsFile = writeSettings(tmp, settingsText(s3, [mine.recipient]));
  ({ copy } = await sendBackup({ archive: archive.file, settingsFile, patience: hurried() }));
  out = path.join(folderIn(tmp, 'out'), 'foliwake.tar.gz');
});
afterEach(() => s3.close());
after(() => {
  age.remove();
  rmSync(tmp, { recursive: true, force: true });
});

const fetchIt = (more = {}) =>
  fetchBackup({ object: 'latest', settingsFile, outFile: out, patience: hurried(), ...more });
const decrypting = (more = {}) => fetchIt({ identityFile: mine.identityFile, ...more });
const filesBeside = () => readdirSync(path.dirname(out));
const modeOf = (file) => statSync(file).mode & 0o777;

describe('a copy that comes back', () => {
  test('decrypted: the archive that was sent, private, and a restore takes it', T, async () => {
    const got = await decrypting();
    assert.deepEqual([got.object, got.isDecrypted, got.isAsRecorded], [copy.object, true, true]);
    assert.ok(readFileSync(out).equals(readFileSync(archive.file)));
    assert.equal(modeOf(out), 0o600);
    assert.deepEqual(filesBeside(), ['foliwake.tar.gz']);
    const { instance } = await restoreDataDir(path.join(folderIn(tmp, 'new'), 'data'), out);
    assert.equal(instance.image.ref, 'example/foliwake:test');
  });

  test('without a private key: the encrypted file, and how to decrypt it', T, async () => {
    const encrypted = `${out}.age`;
    const args = ['data', 'backup-fetch', 'latest', '--settings', settingsFile, '--out', encrypted];
    const ran = await runCli(args);
    assert.equal(ran.code, 0, ran.stderr);
    assert.ok(readFileSync(encrypted).equals(s3.objects.get(copy.object).body));
    assert.equal(modeOf(encrypted), 0o600);
    const command = /\(umask 077; age (.*)\)$/m.exec(ran.stdout)[1];
    assert.match(command, /--identity <file of the private key>/);
    execFileSync('/bin/sh', ['-c', `age ${command.replace('<file of the private key>', mine.identityFile)}`]);
    assert.ok(readFileSync(out).equals(readFileSync(archive.file)));
  });

  test('by its name, and the newest one when nothing is recorded', T, async () => {
    s3.objects.delete(RECORD);
    const lines = [];
    const got = await decrypting({ log: (line) => lines.push(line) });
    assert.match(lines.join('\n'), /No copy is recorded as read back/);
    assert.equal(got.isAsRecorded, null);
    assert.match(got.object, /^mytest\/monthly\//, 'sent after the daily one');
    rmSync(out);
    assert.equal((await decrypting({ object: copy.object })).object, copy.object);
  });

  test('over a connection that breaks, and from a service that does not know ranges', T, async () => {
    for (const ignoresRanges of [false, true]) {
      let broken = 0;
      s3.state.ignoresRanges = ignoresRanges;
      s3.state.fault = ({ kind, key }) =>
        kind === 'get' && key === copy.object && broken++ < 2 ? { after: 900_000 } : null;
      await decrypting();
      assert.ok(broken > 2 || ignoresRanges);
      assert.ok(readFileSync(out).equals(readFileSync(archive.file)));
      rmSync(out);
    }
  });
});

describe('nothing is kept of a copy that is not good', () => {
  const refused = async (expected, more) => {
    assert.match(await messageOf(decrypting(more)), expected);
    assert.deepEqual(filesBeside(), []);
  };

  test('another private key; a file that is no key, whose text is not repeated', T, async () => {
    await refused(/encrypted for other recipients/, { identityFile: other.identityFile });
    const junk = path.join(folderIn(tmp, 'junk'), 'key.txt');
    writeFileSync(junk, 'AGE-SECRET-JUNK-1 my private words\n');
    const message = await messageOf(decrypting({ identityFile: junk }));
    assert.match(message, /could not be decrypted/);
    assert.doesNotMatch(message, /JUNK|my private words/);
    await refused(/is not a file/, { identityFile: `${junk}.none` });
  });

  test('another file under the name of a good copy', T, async () => {
    const { body, etag } = s3.objects.get(copy.object);
    const changed = Buffer.from(body);
    changed[changed.length - 1000] ^= 1;
    s3.objects.set(copy.object, { body: changed, etag });
    await refused(/could not be decrypted|not the file that was recorded/);
    await refused(/not the file that was recorded/, { identityFile: null });
    s3.objects.set(copy.object, { body: body.subarray(0, -1000), etag });
    await refused(/could not be decrypted|not the file that was recorded/);
  });

  test('a name that is no copy of this instance, or not there', T, async () => {
    for (const object of ['../x', 'other/daily/x.tar.gz.age', RECORD])
      await refused(/is not the name of a copy/, { object });
    await refused(/is not in the bucket/, { object: copy.object.replace(/-[0-9a-f]{12}/, '-000000000000') });
  });

  test('a file that is there is not written over', T, async () => {
    writeFileSync(out, 'mine');
    assert.match(await messageOf(decrypting()), /exists already/);
    assert.equal(readFileSync(out, 'utf8'), 'mine');
  });
});

test('what a killed run left is removed by the next one, but not while that one runs', T, async () => {
  const folder = path.join(path.dirname(out), '.foliwake.tar.gz.fetching');
  mkdirSync(folder);
  writeFileSync(path.join(folder, 'part'), 'half of the secrets');
  await withFileLock(path.join(folder, 'lock'), async () => {
    assert.match(await messageOf(decrypting()), /Another run fetches/);
    assert.equal(readFileSync(path.join(folder, 'part'), 'utf8'), 'half of the secrets');
  });
  await decrypting();
  assert.deepEqual(filesBeside(), ['foliwake.tar.gz']);
});

test('a signal leaves nothing behind', T, async () => {
  let child;
  s3.state.fault = ({ kind, key }) => {
    if (kind !== 'get' || key !== copy.object) return null;
    setTimeout(() => child.kill('SIGINT'), 300);
    return new Promise((resolve) => setTimeout(() => resolve(null), 3000));
  };
  const args = ['data', 'backup-fetch', 'latest', '--settings', settingsFile, '--out', out];
  const ran = await runCli([...args, '--identity', mine.identityFile], (started) => (child = started));
  assert.equal(ran.code, 130, ran.stderr);
  assert.deepEqual(filesBeside(), []);
});

test('the output of the command holds no secret, and a key is only named by its file', T, async () => {
  const args = ['data', 'backup-fetch', 'latest', '--settings', settingsFile, '--out', out, '--json'];
  const ran = await runCli([...args, '--identity', mine.identityFile]);
  assert.equal(ran.code, 0, ran.stderr);
  const key = readFileSync(mine.identityFile, 'utf8').trim().split('\n').at(-1);
  for (const text of [ran.stdout, ran.stderr]) {
    assert.equal(text.includes(SECRET_KEY) || text.includes(key), false);
  }
  assert.equal(JSON.parse(ran.stdout).object, copy.object);
  assert.ok(copy.object.startsWith(`${INSTANCE}/`));
});
