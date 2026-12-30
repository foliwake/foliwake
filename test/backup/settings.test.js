// `backup.env` (src/server/backup/remote/settings.ts): private, complete, public keys only; and no message repeats what
// is in it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { readBackupSettings } from '../../dist/server/backup/remote/settings.js';
import { recipientLike } from './age.js';
import { settingsText, writeSettings } from './fixture.js';
import { SECRET_KEY } from './s3-bucket.js';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-backup-settings-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const PLACE = { endpoint: 'https://s3.example.com', bucket: 'copies' };
const textWith = (more, recipients = [recipientLike(1)]) => settingsText(PLACE, recipients, more);

function refused(text, expected, mode) {
  const file = writeSettings(tmp, text, mode);
  assert.throws(
    () => readBackupSettings(file),
    ({ message }) => {
      assert.match(message, expected);
      assert.equal(message.includes(SECRET_KEY), false);
      return true;
    },
  );
}

test('the settings of a good file; each recipient once', () => {
  const [one, two] = [recipientLike(1), recipientLike(2)];
  const settings = readBackupSettings(writeSettings(tmp, textWith({ REGION: null }, [one, two, one])));
  assert.deepEqual(settings.recipients, [one, two]);
  assert.equal(settings.bucket.region, 'us-east-1');
  const spaced = readBackupSettings(writeSettings(tmp, textWith({ RECIPIENTS: `${one}, ${two}` })));
  assert.deepEqual(spaced.recipients, [one, two]);
});

test('a file that others can read is refused', () => {
  refused(textWith({}), /can be read by others.*chmod 600/, 0o640);
  refused(textWith({}), /can be read by others/, 0o604);
});

test('a private key in it is refused, and is not repeated', () => {
  const key = 'AGE-SECRET-KEY-1OBVIOUSLYFAKE';
  for (const text of [textWith({ RECIPIENTS: key }), `${textWith({})}# ${key}\n`]) {
    refused(text, /holds a PRIVATE key/);
    refused(text, /^(?!.*OBVIOUSLYFAKE)/s);
  }
});

test('what is missing, unknown, set twice or not of its form is told by its name', () => {
  refused(
    textWith({ BUCKET: null, SECRET_ACCESS_KEY: '' }),
    /does not set FOLIWAKE_BACKUP_BUCKET, .*SECRET_ACCESS_KEY/,
  );
  refused(`${textWith({})}${SECRET_KEY}\n`, /line 9 is not one of the settings/);
  refused(`${textWith({})}FOLIWAKE_BACKUP_PRUNE=1\n`, /line 9 is not one of the settings/);
  refused(`${textWith({})}FOLIWAKE_BACKUP_REGION=x\n`, /line 9 sets FOLIWAKE_BACKUP_REGION a second time/);
  refused(textWith({ SECRET_ACCESS_KEY: `"${SECRET_KEY}"` }), /line 6: write the value .* without quotes/);
  refused(textWith({ INSTANCE: '../other' }), /INSTANCE must be/);
  refused(textWith({ BUCKET: 'a/b' }), /BUCKET is not the name/);
  for (const endpoint of ['file:///backup', 'https://user:pw@s3.example.com', 'https://s3.example.com/bucket', 'x']) {
    refused(textWith({ ENDPOINT: endpoint }), /ENDPOINT must be the address/);
  }
  refused(textWith({}, [recipientLike(1), 'age1short']), /recipient 2 of .* is not a public key/);
});

test('a recipient of another kind is refused with the way to make one that works', () => {
  const others = [`age1pq1${'q'.repeat(1900)}`, `age1yubikey1${'q'.repeat(58)}`, `age1tag1${'q'.repeat(58)}`];
  for (const other of others) {
    refused(textWith({}, [recipientLike(1), other]), /recipient 2 of .*cannot use.*post-quantum.*age-keygen -pq=false/);
    refused(textWith({}, [recipientLike(1), other]), /^(?!.*qqqq)/s);
  }
});
