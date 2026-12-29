// `foliwake data backup-check`: would a backup arrive, and be read again? It tries what `backup-send` does, with a small
// object, and says what it cannot know. Before it writes anything, it makes sure that the bucket is no storage of a site.
import { mkdtempSync, openSync, closeSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isLoopbackHost } from '@foliwake/release-formats/hosts';

import { DataBackupError } from '../data-files.js';
import { readDefaultStorage, readServerProject } from '../server-project.js';
import { sitesIn } from '../compare-storage.js';
import { encryptFile, requireAge } from './age.js';
import { BackupBucket } from './backup-bucket.js';
import { type LockRules, readLockRules } from './lock-rules.js';
import { type UsedStorage, refuseOwnStorage, storageWarnings } from './own-storage.js';
import { type Patience, patience } from './patience.js';
import { type BackupSettings, readBackupSettings, requireRecipients } from './settings.js';
import { partBytesFor } from './upload.js';

/** `unknown`: it cannot be seen from here, and somebody should look. */
export type FindingKind = 'ok' | 'warning' | 'unknown';

export interface Finding {
  kind: FindingKind;
  text: string;
}

export interface CheckRequest {
  settingsFile: string;
  /** The data folder of the server, whose storages the bucket must not be; null: they are not compared. */
  dataDir: string | null;
  patience?: Partial<Patience>;
}

const MARKER = 'check/last-check.json';

const ok = (text: string): Finding => ({ kind: 'ok', text });
const warning = (text: string): Finding => ({ kind: 'warning', text });
const unknown = (text: string): Finding => ({ kind: 'unknown', text });

function recipientFindings({ recipients }: BackupSettings): Finding[] {
  const accepted = ok(`Recipients: ${recipients.length}, all accepted by age.`);
  if (recipients.length > 1) return [accepted];
  const only = 'There is only one recipient. When its private key is lost, no copy can be read any more, by anybody.';
  return [accepted, warning(`${only} Add a second key, and keep it in another place.`)];
}

function addressFindings({ bucket }: BackupSettings): Finding[] {
  const url = new URL(bucket.endpoint);
  if (url.protocol === 'https:' || isLoopbackHost(url.host)) return [];
  return [
    warning('The address of the bucket is http: the copies are encrypted, but anybody on the way can disturb them.'),
  ];
}

async function usedStorages(dataDir: string): Promise<UsedStorage[]> {
  const project = await readServerProject(dataDir, sitesIn);
  const sites = [...project.sites.values()].flatMap(({ id, store }) =>
    store ? [{ what: `the site ${JSON.stringify(id)}`, endpoint: store.endpoint, bucket: store.bucket }] : [],
  );
  const own = readDefaultStorage(dataDir);
  return own ? [...sites, { what: 'the default storage of new sites', ...own }] : sites;
}

/** Throws when the bucket is a storage of this server. */
async function storageFindings({ bucket }: BackupSettings, dataDir: string | null): Promise<Finding[]> {
  if (dataDir === null) {
    return [unknown('The storages of the sites were not compared with this bucket: name the data folder (--data).')];
  }
  const used = await usedStorages(dataDir);
  refuseOwnStorage(bucket, used);
  return [ok('The bucket is no storage of this server.'), ...storageWarnings(bucket, used).map(warning)];
}

async function siteFindings(bucket: BackupBucket): Promise<Finding[]> {
  const holdsSite = await bucket.holdsSite();
  if (holdsSite) {
    throw new DataBackupError(
      'The bucket is the storage of a site (it has a site.json). A backup needs one of its own.',
    );
  }
  return holdsSite === null ? [ok('The key cannot read outside of its own folder in the bucket.')] : [];
}

/** Sends a few bytes the way of a copy: encrypted, in parts, read back. */
async function trySending(settings: BackupSettings, bucket: BackupBucket, options: Patience): Promise<Finding[]> {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'foliwake-backup-check-'));
  try {
    const file = path.join(folder, 'text');
    writeFileSync(file, 'foliwake data backup-check\n', { mode: 0o600 });
    const fd = openSync(file, 'r');
    const encrypted = encryptFile(fd, settings.recipients, options.signal);
    closeSync(fd);
    const uploaded = await bucket.upload('check', encrypted, partBytesFor(0), () => {});
    await bucket.readBack(uploaded);
    const said = `A small encrypted object was uploaded in parts and read back. It stays there: ${uploaded.object}`;
    return [ok(`${said} (${uploaded.bytes} bytes).`)];
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The record of the last good copy is written over: the bucket must take a new version of the one that was read. */
async function tryReplacing(bucket: BackupBucket, options: Patience): Promise<Finding[]> {
  for (const state of ['begun', 'done']) {
    const text = JSON.stringify({ at: options.clock.now().toISOString(), state });
    await bucket.replace(MARKER, () => `${text}\n`);
  }
  return [ok(`A small file was written and written over: ${bucket.instance}/${MARKER}. It stays there too.`)];
}

function lockFinding(rules: LockRules): Finding {
  if (rules.seen === 'on' && rules.rule) return ok(`Lock: every new object is locked (${rules.rule}).`);
  if (rules.seen === 'on') {
    return unknown(
      'Lock: the bucket can lock objects, and has no rule for all of them. A rule for one folder is not shown here: ' +
        'look at the page of the provider.',
    );
  }
  if (rules.seen === 'off') {
    return warning('Lock: the bucket says that it has none. Whoever gets a key that deletes can delete every copy.');
  }
  return unknown(`Lock: this key cannot see whether there is a rule (${rules.why}). Look at the page of the provider.`);
}

const NOT_TRIED = [
  'Whether this key can delete was not tried: it should not be able to. Look at its rights at the provider.',
  'How long copies are kept, and whether unfinished uploads are removed, are rules of the bucket: look there too.',
].map(unknown);

/** The findings in order. What stops the check is an error: nothing after it was tried. */
export async function checkBackup(request: CheckRequest): Promise<Finding[]> {
  const settings = readBackupSettings(request.settingsFile);
  requireRecipients(request.settingsFile, settings);
  await requireAge();
  const options = patience({ pauses: [1000], ...request.patience });
  const bucket = new BackupBucket(settings, options);
  const findings = [...addressFindings(settings), ...(await storageFindings(settings, request.dataDir))];
  findings.push(...(await siteFindings(bucket)));
  await bucket.list('');
  findings.push(ok(`The key can list ${settings.instance}/ in the bucket.`));
  findings.push(...(await trySending(settings, bucket, options)), ...recipientFindings(settings));
  findings.push(...(await tryReplacing(bucket, options)));
  return [...findings, lockFinding(await readLockRules(settings.bucket)), ...NOT_TRIED];
}
