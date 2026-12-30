// `data backup-fetch` (src/server/backup/remote/fetch.ts): a copy comes back as the file that was sent, private, whole
// or not at all; the private key is read by `age` alone. With the real `age` where it is installed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

import { fetchBackup } from '../../dist/server/backup/remote/fetch.js';
import { sendBackup } from '../../dist/server/backup/remote/send.js';
import { restoreDataDir } from '../../dist/server/data-backup.js';
import { useAge } from './age.js';
import {
  INSTANCE,
  folderIn,
  hurried,
  makeArchive,
  messageOf,
  runCli,
  saidBy,
  settingsText,
  writeSettings,
} from './fixture.js';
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
async function waitFor(isDone) {
  for (let tried = 0; !isDone() && tried < 500; tried++) await new Promise((resolve) => setTimeout(resolve, 10));
}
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
    const command = /^ +(\(umask .*\))$/m.exec(ran.stdout)[1].replace('<file of the private key>', mine.identityFile);
    const decrypt = () => spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
    // Something is there already: it stays as it is.
    const folder = `${encrypted}.decrypted`;
    writeFileSync(folder, 'mine');
    assert.notEqual(decrypt().status, 0);
    assert.equal(readFileSync(folder, 'utf8'), 'mine');
    rmSync(folder);
    const { status, stderr } = decrypt();
    assert.equal(status, 0, stderr);
    assert.equal(modeOf(folder), 0o700);
    assert.equal(modeOf(path.join(folder, 'foliwake.tar.gz')), 0o600);
    assert.ok(readFileSync(path.join(folder, 'foliwake.tar.gz')).equals(readFileSync(archive.file)));
    assert.match(ran.stdout, /If age fails, delete .*\.decrypted/);
  });

  test('by its name, and the newest one when nothing is recorded', T, async () => {
    s3.objects.delete(RECORD);
    const lines = [];
    const got = await decrypting({ warn: (line) => lines.push(line) });
    assert.match(lines.join('\n'), /No copy is recorded as read back/);
    assert.equal(got.isAsRecorded, null);
    assert.match(got.object, /^mytest\/monthly\//, 'sent after the daily one');
    rmSync(out);
    assert.equal((await decrypting({ object: copy.object })).object, copy.object);
  });

  test('a record that cannot be read does not stop it: the newest one is taken, and that is said', T, async () => {
    s3.objects.set(RECORD, { body: Buffer.from('{ "version": 2 }'), etag: '"record"' });
    const lines = [];
    await decrypting({ warn: (line) => lines.push(line) });
    assert.match(lines.join('\n'), /last-good\.json in the bucket cannot be read[^]*Taking the newest one/);
    assert.ok(readFileSync(out).equals(readFileSync(archive.file)));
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

describe('what is beside the new file already', () => {
  const PREFIX = '.foliwake.tar.gz.fetching-';
  const args = () => ['data', 'backup-fetch', 'latest', '--settings', settingsFile, '--out', out];
  const decryptingArgs = () => [...args(), '--identity', mine.identityFile];

  test('a folder, a link to one, whatever they are called: not used, not changed, not emptied', T, async () => {
    const beside = path.dirname(out);
    const folders = ['.foliwake.tar.gz.fetching', `${PREFIX}abcdef`].map((name) => path.join(beside, name));
    for (const folder of folders) {
      mkdirSync(folder, { mode: 0o755 });
      writeFileSync(path.join(folder, 'part'), 'of somebody else');
    }
    const elsewhere = folderIn(tmp, 'elsewhere');
    writeFileSync(path.join(elsewhere, 'part'), 'of somebody else');
    symlinkSync(elsewhere, path.join(beside, `${PREFIX}linked`));
    const before = [...folders, elsewhere].map(modeOf);
    const ran = await runCli(decryptingArgs());
    assert.equal(ran.code, 0, ran.stderr);
    assert.deepEqual([...folders, elsewhere].map(modeOf), before);
    for (const folder of [...folders, elsewhere]) {
      assert.deepEqual(readdirSync(folder), ['part']);
      assert.equal(readFileSync(path.join(folder, 'part'), 'utf8'), 'of somebody else');
    }
    assert.equal(filesBeside().length, 4);
  });

  test('what a killed run left does not stop the next one, which names it and its size', T, async () => {
    let child;
    s3.state.fault = async ({ kind, key }) => {
      if (kind !== 'get' || key !== copy.object || child.killed) return null;
      await waitFor(() => filesBeside().length > 0);
      child.kill('SIGKILL');
      return 'drop';
    };
    await runCli(decryptingArgs(), (started) => (child = started));
    const [left] = filesBeside();
    assert.ok(left.startsWith(PREFIX));
    writeFileSync(path.join(path.dirname(out), left, 'part'), 'half of the secrets');
    const ran = await runCli(decryptingArgs());
    assert.equal(ran.code, 0, ran.stderr);
    assert.ok(saidBy(ran).includes(`${left} (19 bytes)`), ran.stderr);
    assert.deepEqual(filesBeside(), [left, 'foliwake.tar.gz']);
  });

  test('a folder with such a name is not said to be ours, nor to be deleted; --json tells it too', T, async () => {
    const folder = path.join(path.dirname(out), `${PREFIX}abcdef`);
    mkdirSync(folder);
    writeFileSync(path.join(folder, 'letter'), 'mine');
    s3.objects.set(RECORD, { body: Buffer.from('{ damaged'), etag: '"record"' });
    const isAbout = [/last-good\.json in the bucket cannot be read/, /No copy is recorded/, /abcdef \(4 bytes\)/];
    const tellsAll = ({ warnings }) => {
      assert.equal(warnings.length, isAbout.length);
      for (const [index, words] of isAbout.entries()) assert.match(warnings[index], words);
      assert.match(warnings.at(-1), /or be something else: look into it/);
      assert.doesNotMatch(warnings.at(-1), /delete|earlier run left/);
    };
    const good = await runCli([...decryptingArgs(), '--json']);
    assert.equal(good.code, 0, good.stderr);
    tellsAll(JSON.parse(good.stdout));
    rmSync(out);
    const bad = await runCli([...args(), '--identity', other.identityFile, '--json']);
    assert.equal(bad.code, 1);
    tellsAll(JSON.parse(bad.stdout));
  });

  test('a disk without room: the refusal names what an earlier run left', T, async () => {
    const left = path.join(path.dirname(out), `${PREFIX}abcdef`);
    mkdirSync(left);
    writeFileSync(path.join(left, 'part'), 'half of the secrets');
    s3.objects.set(copy.object, { body: { length: 10 ** 15 }, etag: '"huge"' });
    const message = await messageOf(decrypting());
    assert.match(message, /disk is full/);
    assert.ok(message.includes(`${left} (19 bytes)`), message);
    assert.deepEqual(readdirSync(left), ['part']);
    const { code, stdout } = await runCli([...decryptingArgs(), '--json']);
    assert.equal(code, 1);
    assert.match(JSON.parse(stdout).warnings.join('\n'), /abcdef \(19 bytes\)/);
  });

  test('of two runs for one file the later one ends with an error and writes over nothing', T, async () => {
    const results = await Promise.allSettled([decrypting(), decrypting()]);
    const failed = results.filter(({ status }) => status === 'rejected');
    assert.equal(failed.length, 1);
    assert.match(failed[0].reason.message, /exists already/);
    assert.ok(readFileSync(out).equals(readFileSync(archive.file)));
    assert.deepEqual(filesBeside(), ['foliwake.tar.gz']);
  });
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
