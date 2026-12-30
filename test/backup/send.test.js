// `data backup-send` (src/server/backup/remote/): encrypted before it leaves, whole or not at all, good only once it
// was read back, and never in the place of another copy.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

import { emptyRecord, recordText } from '../../dist/server/backup/remote/record.js';
import { sendBackup } from '../../dist/server/backup/remote/send.js';
import { StateFile } from '../../dist/server/backup/remote/state-file.js';
import { backupDataDir } from '../../dist/server/data-backup.js';
import { withFileLock } from '../../dist/shared/file-lock.js';
import { useStandIn } from './age.js';
import {
  addSiteIn,
  PART,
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
const DAILY = /^mytest\/daily\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{12}\.tar\.gz\.age$/;
const RECORD = 'mytest/last-good.json';
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-backup-send-'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

let age;
let s3;
/** Of more than two parts. */
let archive;
let pair;
let stateDir;
let settingsFile;

before(async () => {
  archive = await makeArchive(tmp, { size: 2 * PART + 1000 });
});
beforeEach(async () => {
  age = useStandIn(tmp);
  s3 = await startBucket();
  pair = age.pair(1);
  stateDir = folderIn(tmp, 'state');
  settingsFile = writeSettings(tmp, settingsText(s3, [pair.recipient, age.pair(2).recipient]));
});
afterEach(async () => {
  await s3.close();
  age.remove();
});
after(() => rmSync(tmp, { recursive: true, force: true }));

const request = (more = {}) => ({ archive: archive.file, settingsFile, stateDir, patience: hurried(), ...more });
const send = (more) => sendBackup(request(more));
const stateNow = () => JSON.parse(readFileSync(path.join(stateDir, 'backup-state.json'), 'utf8'));
const copies = () => s3.keys('.tar.gz.age');

/** Nothing was kept: no copy, no unfinished upload, no word of a good one. */
function assertNothingKept() {
  assert.deepEqual(copies(), []);
  assert.equal(s3.uploads.size, 0, 'the multipart upload is given up');
  assert.equal(s3.objects.has(RECORD), false);
}

describe('a copy that arrives', () => {
  test('is uploaded in parts, read back and recorded; the first of a month twice', T, async () => {
    const { copy, monthly } = await send();
    assert.match(copy.object, DAILY);
    assert.match(monthly.object, /^mytest\/monthly\//);
    assert.deepEqual(copies(), [copy.object, monthly.object]);
    const { body } = s3.objects.get(copy.object);
    assert.deepEqual([copy.bytes, copy.sha256], [body.length, sha256(body)]);
    const parts = s3.calls.filter(({ kind, key }) => kind === 'part' && key === copy.object);
    assert.deepEqual(
      parts.map(({ part, body: { length } }) => [part, length]),
      [
        [1, PART],
        [2, PART],
        [3, body.length - 2 * PART],
      ],
    );
    const record = s3.json(RECORD);
    assert.deepEqual(record.readBack, copy);
    assert.deepEqual(record.monthly, monthly);
    assert.equal(record.rehearsed, null);
    assert.equal(record.readBack.image.ref, 'example/foliwake:test');
    assert.deepEqual(stateNow(), record);
  });

  test('the time it was uploaded is not the time it was read back', T, async () => {
    let now = Date.now();
    const clock = { now: () => new Date((now += 1000)), pause: async () => {} };
    await send({ patience: { clock } });
    const { uploaded, readBack } = s3.json(RECORD);
    assert.equal(uploaded.object, readBack.object);
    assert.ok(uploaded.at < readBack.at);
  });

  test('a second one of the month has a name of its own; nothing is deleted or written over', T, async () => {
    const first = await send();
    const before = new Map(s3.objects);
    const second = await send();
    assert.equal(second.monthly, null);
    assert.notEqual(second.copy.object, first.copy.object);
    for (const key of [first.copy.object, first.monthly.object]) assert.equal(s3.objects.get(key), before.get(key));
    assert.equal(copies().length, 3);
    assert.equal(s3.count('delete'), 0);
    assert.equal(s3.json(RECORD).readBack.object, second.copy.object);
  });

  test('a bucket that locks each new object takes it: every write states its checksum', T, async () => {
    s3.state.locksAll = true;
    await send();
    await send();
    assert.equal(copies().length, 3);
  });

  test('a new month gets one more', T, async () => {
    await send();
    const later = new Date();
    later.setUTCMonth(later.getUTCMonth() + 1, 15);
    const { monthly } = await send({ patience: hurried(later.getTime()) });
    assert.ok(monthly);
  });

  test('an older archive that is sent later does not become the last good copy', T, async () => {
    const old = { now: () => new Date(Date.now() - 48 * 3_600_000), pause: async () => {} };
    const older = await makeArchive(tmp, { clock: old });
    const { copy } = await send();
    const sent = await send({ archive: older.file });
    assert.equal(s3.json(RECORD).readBack.object, copy.object);
    assert.equal(s3.json(RECORD).uploaded.object, sent.copy.object);
  });

  describe('one that was made with a clock in the future', () => {
    let wrong;
    before(async () => {
      const future = { now: () => new Date(Date.now() + 400 * 86_400_000), pause: async () => {} };
      wrong = await makeArchive(tmp, { clock: future });
    });
    const recorded = () => [s3.json(RECORD).readBack.object, stateNow().readBack.object];

    test('does not hide the later ones', T, async () => {
      const lines = [];
      await send({ archive: wrong.file, log: (line) => lines.push(line) });
      assert.match(lines.join('\n'), /in the future: check the clock/);
      const { copy } = await send();
      assert.deepEqual(recorded(), [copy.object, copy.object]);
    });

    test('does not take the place of a good one', T, async () => {
      const { copy } = await send();
      await send({ archive: wrong.file });
      assert.deepEqual(recorded(), [copy.object, copy.object]);
    });
  });
});

describe('the two records, on the server and in the bucket', () => {
  test('a new folder of the server learns of the newer copy that the bucket knows', T, async () => {
    const old = { now: () => new Date(Date.now() - 48 * 3_600_000), pause: async () => {} };
    const older = await makeArchive(tmp, { clock: old });
    await send();
    stateDir = folderIn(tmp, 'state');
    await send({ archive: older.file });
    assert.deepEqual(stateNow(), s3.json(RECORD));
  });

  describe('the server knows a newer copy than the record of the bucket', () => {
    let older;
    before(async () => {
      const old = { now: () => new Date(Date.now() - 48 * 3_600_000), pause: async () => {} };
      older = await makeArchive(tmp, { clock: old });
    });

    test('that missed it: the next good record of the bucket names it', T, async () => {
      const isRecord = ({ kind, key }) => kind === 'put' && key === RECORD;
      s3.state.fault = (call) => (isRecord(call) ? { status: 403, code: 'AccessDenied' } : null);
      assert.match(await messageOf(send()), /could not be recorded/);
      const { readBack } = stateNow();
      s3.state.fault = () => null;
      await send({ archive: older.file });
      assert.deepEqual(s3.json(RECORD).readBack, readBack);
      assert.deepEqual(stateNow(), s3.json(RECORD));
    });

    test('of another bucket: this one names only what it has, and gets a copy of the month', T, async () => {
      await send();
      s3.objects.clear();
      const { copy, monthly } = await send({ archive: older.file });
      assert.equal(s3.json(RECORD).readBack.object, copy.object);
      assert.equal(s3.json(RECORD).monthly.object, monthly.object);
    });
  });

  test('what another run writes at the same time is not lost', T, async () => {
    const state = new StateFile(stateDir, 'mytest');
    await send();
    const { readBack: copy } = stateNow();
    const news = { uploaded: { ...copy, at: '2026-01-01T00:00:00.000Z' }, rehearsed: copy, monthly: copy };
    const lock = path.join(stateDir, '.backup-state.lock');
    writeFileSync(path.join(stateDir, 'backup-state.json'), recordText(emptyRecord('mytest')));
    let writes;
    await withFileLock(lock, async () => {
      writes = Object.entries(news).map(([name, value]) => state.merge({ [name]: value }, new Date()));
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(stateNow().monthly, null, 'they wait for the one who holds the lock');
    });
    await Promise.all(writes);
    assert.deepEqual(stateNow(), { ...emptyRecord('mytest'), ...news });
  });

  const args = () => ['--from', archive.file, '--settings', settingsFile, '--state', stateDir];
  const NEWER = '{ "version": 2, "instance": "mytest", "more": true }';

  test('one in the bucket that cannot be read is kept; the copy is sent, and the exit code is 1', T, async () => {
    for (const text of ['{ damaged', NEWER]) {
      s3.objects.clear();
      s3.objects.set(RECORD, { body: Buffer.from(text), etag: '"record"' });
      const ran = await runCli(['data', 'backup-send', ...args()]);
      assert.equal(ran.code, 1);
      assert.match(saidBy(ran), /is a good copy.*last-good\.json in the bucket cannot be read/);
      assert.equal(s3.objects.get(RECORD).body.toString(), text);
      assert.equal(copies().length, 1);
      assert.equal(stateNow().readBack.object, copies()[0]);
    }
  });

  test('one in the bucket that the key may not read is kept too, and does not stop the copy', T, async () => {
    const record = { body: Buffer.from(recordText(emptyRecord('mytest'))), etag: '"record"' };
    s3.objects.set(RECORD, record);
    s3.state.fault = ({ kind, key }) =>
      kind === 'get' && key === RECORD ? { status: 403, code: 'AccessDenied' } : null;
    const ran = await runCli(['data', 'backup-send', ...args(), '--json']);
    assert.equal(ran.code, 1);
    const { error, warnings } = JSON.parse(ran.stdout);
    assert.match(error.message, /is a good copy.*last-good\.json in the bucket cannot be read: this key may not/);
    assert.match(warnings.join(), /this key may not read it/);
    assert.equal(s3.objects.get(RECORD), record);
    assert.equal(copies().length, 1);
  });

  test(
    'one on the server that cannot be read is kept; the bucket has the copy, and the exit code is 1',
    T,
    async () => {
      const file = path.join(stateDir, 'backup-state.json');
      writeFileSync(file, NEWER);
      const ran = await runCli(['data', 'backup-send', ...args()]);
      assert.equal(ran.code, 1);
      assert.match(saidBy(ran), /is a good copy.*backup-state\.json cannot be read/);
      assert.equal(readFileSync(file, 'utf8'), NEWER);
      assert.equal(copies().length, 2);
      assert.equal(s3.json(RECORD).readBack.object, copies()[0]);
    },
  );
});

describe('what leaves the computer', () => {
  test(
    'no byte of the archive, no key and no secret, neither to the bucket nor to anybody who reads along',
    T,
    async () => {
      const args = ['--from', archive.file, '--settings', settingsFile, '--state', stateDir];
      const ran = await runCli(['data', 'backup-send', ...args, '--json']);
      assert.equal(ran.code, 0, ran.stderr);
      const plain = readFileSync(archive.file);
      const isSent = (bytes) => s3.calls.some(({ body }) => body.includes(bytes));
      for (const at of [0, 100_000, PART + 5000, plain.length - 64]) {
        assert.equal(isSent(plain.subarray(at, at + 64)), false, `the bytes of the archive at ${at}`);
      }
      const state = readFileSync(path.join(stateDir, 'backup-state.json'), 'utf8');
      const record = s3.objects.get(RECORD).body.toString();
      const headers = JSON.stringify(s3.calls.map((call) => call.headers));
      for (const text of [ran.stdout, ran.stderr, state, record, headers, age.calls()]) {
        assert.equal(text.includes(SECRET_KEY), false);
      }
      assert.equal(age.calls().includes('AWS_'), false);
      const environments = age
        .calls()
        .trim()
        .split('\n')
        .map((line) => Object.keys(JSON.parse(line).env));
      const isExpected = (name) => ['PATH', 'PWD', 'SHLVL', '_', 'OLDPWD', '__CF_USER_TEXT_ENCODING'].includes(name);
      assert.deepEqual(
        environments.flat().filter((name) => !isExpected(name)),
        [],
      );
      assert.equal(JSON.parse(ran.stdout).copy.object, s3.json(RECORD).readBack.object);
    },
  );

  test('the program that encrypts is told nothing but where programs are', T, async () => {
    process.env.OBVIOUSLY_FAKE_TOKEN = 'token';
    try {
      await send();
    } finally {
      delete process.env.OBVIOUSLY_FAKE_TOKEN;
    }
    assert.ok(age.calls().includes('--encrypt'));
    assert.equal(age.calls().includes('OBVIOUSLY_FAKE_TOKEN'), false);
  });

  test('a program that does not encrypt: nothing is sent', T, async () => {
    age.setMode('plain');
    assert.match(await messageOf(send()), /not encrypted/);
    assert.deepEqual([s3.count('create'), s3.count('part'), s3.count('put')], [0, 0, 0]);
  });

  test('a program that gives out less than it read, or nothing any more: no copy', T, async () => {
    age.setMode('short');
    assert.match(await messageOf(send()), /gave out less than/);
    assertNothingKept();
    age.setMode('hang');
    assert.match(await messageOf(send({ patience: hurried(null, { silenceMs: 200 }) })), /gave out nothing any more/);
    assertNothingKept();
    age.setMode('linger');
    assert.match(await messageOf(send({ patience: hurried(null, { silenceMs: 2000 }) })), /gave out nothing any more/);
    assertNothingKept();
  });

  test('without the program the message says how to get it, and nothing is asked of the bucket', T, async () => {
    const { PATH } = process.env;
    process.env.PATH = folderIn(tmp, 'empty');
    try {
      assert.match(await messageOf(send()), /`age` is not installed.*install the package `age`/s);
    } finally {
      process.env.PATH = PATH;
    }
    assert.equal(s3.calls.length, 0);
  });
});

describe('an upload that is disturbed', () => {
  test('a program that ends in the middle leaves no copy', T, async () => {
    age.setMode(`die:${PART + 5_000_000}`);
    assert.match(await messageOf(send()), /did not encrypt/);
    assert.ok(s3.count('part') >= 1);
    assertNothingKept();
  });

  test('a connection that breaks once is no failure', T, async () => {
    let broken = 0;
    s3.state.fault = ({ kind, part }) => (kind === 'part' && part === 2 && broken++ === 0 ? 'drop' : null);
    const { copy } = await send();
    assert.equal(broken > 1, true);
    assert.equal(sha256(s3.objects.get(copy.object).body), copy.sha256);
  });

  test('one that stays broken leaves no copy, and the next run is good', T, async () => {
    s3.state.fault = ({ kind, part }) => (kind === 'part' && part === 2 ? 'drop' : null);
    assert.match(await messageOf(send()), /could not be uploaded: the service cannot be reached/);
    assertNothingKept();
    s3.state.fault = () => null;
    await send();
    assert.equal(copies().length, 2);
  });

  test('a lost answer to the last request is looked into, not guessed', T, async () => {
    let lost = 0;
    s3.state.fault = ({ kind }) => (kind === 'complete' && lost++ === 0 ? 'lose' : null);
    const { copy } = await send();
    assert.equal(sha256(s3.objects.get(copy.object).body), copy.sha256);
  });

  test('a signal gives the upload up, and the command ends with its code', T, async () => {
    let child;
    s3.state.fault = ({ kind, part }) => {
      if (kind !== 'part' || part !== 2) return null;
      child.kill('SIGTERM');
      return new Promise((resolve) => setTimeout(() => resolve(null), 3000));
    };
    const args = ['--from', archive.file, '--settings', settingsFile, '--state', stateDir];
    const ran = await runCli(['data', 'backup-send', ...args], (started) => (child = started));
    assert.equal(ran.code, 143, ran.stderr);
    assert.match(ran.stderr, /Stopped \(SIGTERM\)/);
    assert.equal(s3.count('abort'), 1);
    assertNothingKept();
  });

  test(
    'a signal that comes when all is done: the copy is recorded, and the command ends with its code',
    T,
    async () => {
      await send();
      let child;
      // The month has its copy already: the record is the last that is written to the bucket.
      s3.state.fault = async ({ kind, key }) => {
        if (kind !== 'put' || key !== RECORD) return null;
        child.kill('SIGTERM');
        await new Promise((resolve) => setTimeout(resolve, 500));
        return null;
      };
      const before = s3.json(RECORD).readBack.object;
      const args = ['--from', archive.file, '--settings', settingsFile, '--state', stateDir];
      const ran = await runCli(['data', 'backup-send', ...args], (started) => (child = started));
      assert.equal(ran.code, 143, ran.stderr);
      assert.match(ran.stderr, /Stopped \(SIGTERM\)\. The work was already done/);
      assert.notEqual(s3.json(RECORD).readBack.object, before);
    },
  );

  test('an archive that changes while it is sent is no copy', T, async () => {
    // Large enough that it is still being read when the first part goes: a copy read whole before would be right.
    const changing = await makeArchive(tmp, { size: 3 * PART });
    s3.state.fault = ({ kind }) => void (kind === 'create' && appendFileSync(changing.file, 'more')) ?? null;
    assert.match(await messageOf(send({ archive: changing.file })), /changed while it was sent/);
    assertNothingKept();
  });

  test('a name that is taken is never written over', T, async () => {
    const other = { body: Buffer.from('of somebody else'), etag: '"other"' };
    let taken;
    s3.state.fault = ({ kind, key }) => {
      if (kind === 'complete' && !taken) s3.objects.set((taken = key), other);
      return null;
    };
    assert.match(await messageOf(send()), /is in the bucket already/);
    assert.equal(s3.objects.get(taken), other);
    assert.equal(s3.uploads.size, 0);
  });
});

describe('uploaded is not read back', () => {
  /** The bucket keeps something else than it was sent. */
  const damage = () => {
    s3.state.fault = ({ kind, key }) => {
      if (kind !== 'get' || !DAILY.test(key)) return null;
      const { body, etag } = s3.objects.get(key);
      const other = Buffer.from(body);
      other[100] ^= 1;
      s3.objects.set(key, { body: other, etag });
      return null;
    };
  };

  test(
    'another file in the bucket: the copy is not good, and the one before it stays the last good one',
    T,
    async () => {
      const good = await send();
      damage();
      assert.match(await messageOf(send()), /uploaded, but the bucket gives back another file/);
      assert.equal(s3.json(RECORD).readBack.object, good.copy.object);
      const { uploaded, readBack } = stateNow();
      assert.equal(readBack.object, good.copy.object);
      assert.notEqual(uploaded.object, good.copy.object);
    },
  );

  test('a connection that breaks while it is read back: it goes on where it was', T, async () => {
    let broken = 0;
    const isFirst = ({ kind, key }) => kind === 'get' && DAILY.test(key) && broken++ < 2;
    s3.state.fault = (call) => (isFirst(call) ? { after: 5_000_000 } : null);
    const { copy } = await send();
    const reads = s3.calls.filter(({ kind, key }) => kind === 'get' && key === copy.object);
    assert.equal(reads.length, 3);
    assert.match(reads[1].headers.range, /^bytes=[1-9]\d*-$/);
  });

  test('a record that cannot be written: said, and the copy is named', T, async () => {
    s3.state.fault = ({ kind, key }) =>
      kind === 'put' && key === RECORD ? { status: 403, code: 'AccessDenied' } : null;
    assert.match(await messageOf(send()), /is a good copy, it was read back; but it could not be recorded.*403/);
  });

  test('a month that failed is tried again by the next run', T, async () => {
    s3.state.fault = ({ kind, key }) => (kind === 'create' && key.includes('/monthly/') ? { status: 503 } : null);
    assert.match(await messageOf(send()), /is a good copy and recorded, but the one of this month was not made/);
    assert.ok(s3.json(RECORD).readBack);
    s3.state.fault = () => null;
    assert.ok((await send()).monthly);
  });
});

describe('refused before anything is sent', () => {
  const refused = async (expected, more) => {
    assert.match(await messageOf(send(more)), expected);
    assert.deepEqual(s3.keys(), []);
  };

  test('a bucket that a site of the archive is stored in', T, async () => {
    const { refuseOwnStorage, storagesOf } = await import('../../dist/server/backup/remote/own-storage.js');
    const sites = [{ id: 'docs', storage: { endpoint: 'https://S3.example.com:443/', bucket: 'site', region: null } }];
    const at = (endpoint, bucket) => () => refuseOwnStorage({ endpoint, bucket }, storagesOf(sites));
    assert.throws(at('https://s3.example.com', 'site'), /is the storage of the site "docs"/);
    at('https://s3.example.com', 'copies')();
    at('https://other.example.com', 'site')();
    const amazon = [{ what: 'a site', endpoint: 'https://s3.amazonaws.com', bucket: 'site' }];
    const regional = { endpoint: 'https://s3.eu-central-1.amazonaws.com', bucket: 'site' };
    assert.throws(() => refuseOwnStorage(regional, amazon), /is the storage of a site/);
  });

  test('the storage of a site that the archive knows, by the command', T, async () => {
    const other = await makeArchive(tmp, { prepare: (data) => addSiteIn(data, s3) });
    const ran = await runCli(['data', 'backup-send', '--from', other.file, '--settings', settingsFile]);
    assert.equal(ran.code, 1);
    assert.match(saidBy(ran), /The bucket copies is the storage of the site "shop"/);
    assert.equal(s3.calls.length, 0);
  });

  test('an archive of the data alone, a damaged one, and no archive', T, async () => {
    const file = path.join(folderIn(tmp, 'data-alone'), 'data.tar.gz');
    await backupDataDir(archive.data, file);
    await refused(/holds the data alone/, { archive: file });
    await refused(/not a file/, { archive: `${file}.none` });
    appendFileSync(file, 'x');
    await refused(/./, { archive: file });
    assert.equal(s3.calls.length, 0);
  });

  test('a wrong key, a wrong clock, a service without multipart uploads: each in its own words', T, async () => {
    const wrong = writeSettings(tmp, settingsText(s3, [pair.recipient], { ACCESS_KEY_ID: 'another-key' }));
    await refused(/does not take the key.*InvalidAccessKeyId/, { settingsFile: wrong });
    s3.state.fault = () => ({ status: 403, code: 'RequestTimeTooSkewed' });
    await refused(/clock of this computer is wrong/);
    s3.state.fault = ({ kind }) => (kind === 'create' ? { status: 501, code: 'NotImplemented' } : null);
    await refused(/the service cannot do this \(HTTP 501/);
    const nowhere = writeSettings(tmp, settingsText({ ...s3, bucket: 'not-there' }, [pair.recipient]));
    await refused(/no such bucket/, { settingsFile: nowhere });
  });

  test('a key that is told 403 for what is not there (its list has a prefix) can still send', T, async () => {
    s3.state.fault = ({ kind, key }) =>
      kind === 'get' && !s3.objects.has(key) ? { status: 403, code: 'AccessDenied' } : null;
    assert.ok((await send()).copy);
  });
});
