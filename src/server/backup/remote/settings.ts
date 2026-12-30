// `backup.env`: where the copies of an instance go, and the key for it. A file of its own, never the server's `.env`: a
// server that is broken into must not hold the key of its own backups. Only public keys of `age` are in it; a private
// one is refused. No message quotes a value of the file.
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';

import { storageProblems } from '../../../sites/storage-config.js';
import type { S3StoreOptions } from '../../../store/s3.js';
import { DataBackupError } from '../data-files.js';

export interface BackupSettings {
  /** The first part of every name in the bucket. */
  instance: string;
  bucket: S3StoreOptions;
  /** Public keys of `age`, each once. Reading a copy needs none. */
  recipients: string[];
}

const PREFIX = 'FOLIWAKE_BACKUP_';
const REQUIRED = ['ENDPOINT', 'BUCKET', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', 'INSTANCE'] as const;
const NAMES: ReadonlySet<string> = new Set([...REQUIRED, 'REGION', 'RECIPIENTS']);

const LINE = /^([A-Z][A-Z0-9_]*)=(.*)$/;
/** One word without quotes; the recipients are several. */
const WORD = /^[\x21\x23-\x26\x28-\x7e]*$/;
const MAX_BYTES = 64 * 1024;
const DEFAULT_REGION = 'us-east-1';

/** As `foliwake docker` names an instance. */
const INSTANCE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A native public key of `age`: `age1` and 58 characters of Bech32. */
const RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;
const PRIVATE_KEY = /AGE-SECRET-KEY-|AGE-PLUGIN-|PRIVATE KEY/i;

function readPrivateText(file: string): string {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch (error) {
    const isMissing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new DataBackupError(`${file} ${isMissing ? 'does not exist' : 'cannot be read'}: it holds the settings.`);
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_BYTES) throw new DataBackupError(`${file} is not a file of settings.`);
    if ((stats.mode & 0o077) !== 0) {
      throw new DataBackupError(
        `${file} can be read by others, and it holds a key. Make it private: chmod 600 ${file}`,
      );
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** One setting of a line: its name without the prefix, and its value. */
function settingOf(line: string, where: string): [string, string] {
  const [, name = '', value = ''] = LINE.exec(line) ?? [];
  const short = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : '';
  if (!NAMES.has(short)) {
    throw new DataBackupError(`${where} is not one of the settings ${[...NAMES].map((n) => PREFIX + n).join(', ')}.`);
  }
  const words = short === 'RECIPIENTS' ? value.split(/[\s,]+/) : [value];
  if (!words.every((word) => WORD.test(word))) {
    throw new DataBackupError(`${where}: write the value of ${name} as it is, without quotes and spaces.`);
  }
  return [short, value];
}

function valuesOf(file: string, text: string): Map<string, string> {
  if (PRIVATE_KEY.test(text)) {
    throw new DataBackupError(
      `${file} holds a PRIVATE key. Only public keys (age1…) belong here. Take it out, and make a new pair of ` +
        'keys: whoever could read this server may know this one.',
    );
  }
  const values = new Map<string, string>();
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const where = `${file}: line ${index + 1}`;
    const [name, value] = settingOf(line, where);
    if (values.has(name)) throw new DataBackupError(`${where} sets ${PREFIX}${name} a second time.`);
    values.set(name, value);
  }
  return values;
}

/** The rules of a site's storage hold for this bucket too; a local folder is no other place. */
function checkAddress(file: string, endpoint: string, bucket: string): void {
  const problemsOf = (storage: { endpoint: string; bucket: string }) =>
    storageProblems({ ...storage, accessKeyEnv: 'A', secretKeyEnv: 'B' }, '').length > 0;
  if (!/^https?:/i.test(endpoint) || problemsOf({ endpoint, bucket: 'any-bucket' })) {
    const form = 'the address of the S3 service alone, such as https://s3.example.com, without the bucket';
    throw new DataBackupError(`${file}: ${PREFIX}ENDPOINT must be ${form}.`);
  }
  if (problemsOf({ endpoint: 'https://s3.example.com', bucket })) {
    throw new DataBackupError(`${file}: ${PREFIX}BUCKET is not the name of a bucket.`);
  }
}

const HOW_TO_MAKE =
  'Make one with the `age-keygen` of the Foliwake image, or with `age-keygen -pq=false` (age 1.3 or newer).';

/** Every other kind that `age` knows: post-quantum (`age1pq1…`, what age 1.4 makes unasked), of a plugin, of SSH. */
const isOtherKind = (recipient: string): boolean => /^(age1[0-9a-z]+1|ssh-)/.test(recipient);

function recipientsOf(file: string, value: string): string[] {
  const recipients = [...new Set(value.split(/[\s,]+/).filter(Boolean))];
  const wrong = recipients.findIndex((recipient) => !RECIPIENT.test(recipient));
  if (wrong === -1) return recipients;
  const which = `${file}: recipient ${wrong + 1} of ${PREFIX}RECIPIENTS`;
  const problem = isOtherKind(recipients[wrong]!)
    ? 'is a key of a kind that the `age` of the Foliwake image cannot use, such as a post-quantum one (age1pq1…)'
    : 'is not a public key of age (age1 and 58 characters)';
  throw new DataBackupError(`${which} ${problem}. ${HOW_TO_MAKE}`);
}

/** Reads the settings; every problem is told by the name of the setting or its line, never with its value. */
export function readBackupSettings(file: string): BackupSettings {
  const values = valuesOf(file, readPrivateText(file));
  const valueOf = (name: (typeof REQUIRED)[number] | 'REGION' | 'RECIPIENTS') => values.get(name) ?? '';
  const missing = REQUIRED.filter((name) => !valueOf(name)).map((name) => PREFIX + name);
  if (missing.length > 0) throw new DataBackupError(`${file} does not set ${missing.join(', ')}.`);
  if (!INSTANCE_NAME.test(valueOf('INSTANCE'))) {
    const form = '1 to 40 lowercase letters, digits and dashes, starting with a letter or digit';
    throw new DataBackupError(`${file}: ${PREFIX}INSTANCE must be ${form}.`);
  }
  checkAddress(file, valueOf('ENDPOINT'), valueOf('BUCKET'));
  return {
    instance: valueOf('INSTANCE'),
    bucket: {
      endpoint: valueOf('ENDPOINT'),
      bucket: valueOf('BUCKET'),
      region: valueOf('REGION') || DEFAULT_REGION,
      accessKeyId: valueOf('ACCESS_KEY_ID'),
      secretAccessKey: valueOf('SECRET_ACCESS_KEY'),
    },
    recipients: recipientsOf(file, valueOf('RECIPIENTS')),
  };
}

/** For work that encrypts. */
export function requireRecipients(file: string, { recipients }: BackupSettings): void {
  if (recipients.length > 0) return;
  throw new DataBackupError(`${file} does not set ${PREFIX}RECIPIENTS: without a public key nothing is sent.`);
}
