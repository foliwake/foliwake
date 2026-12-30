// `foliwake data backup-send`: an archive of an instance, encrypted, into a bucket of its own. In this order, so that
// each word is true when it is said: the archive is read whole and must be one that a restore takes; it is encrypted
// and uploaded; the object is read back and compared; only then the record of the last good copy names it.
import { closeSync, openSync, statSync } from 'node:fs';

import { readArchive } from '../archive-reader.js';
import { DataBackupError } from '../data-files.js';
import { type Encrypted, encryptFile, requireAge } from './age.js';
import { BackupBucket } from './backup-bucket.js';
import { Journal } from './journal.js';
import type { CopyKind } from './names.js';
import { refuseOwnStorage, refuseSiteStorage, storagesOf } from './own-storage.js';
import { type Patience, patience } from './patience.js';
import { type Copy, type CopySource, hasMonthly, isInFuture, sourceOf } from './record.js';
import { type BackupSettings, readBackupSettings, requireRecipients } from './settings.js';
import { StateFile } from './state-file.js';

export interface SendRequest {
  archive: string;
  settingsFile: string;
  /** The folder of the state file; null: none is written. */
  stateDir?: string | null;
  patience?: Partial<Patience>;
  log?: (line: string) => void;
  /** Told what somebody should know or look at; without it, `log` is. */
  warn?: (line: string) => void;
}

export interface SendSummary {
  /** The copy, which was read back. */
  copy: Copy;
  /** This month's own copy, when this run made it. */
  monthly: Copy | null;
}

interface Archive {
  file: string;
  bytes: number;
  /** Which file it is, and in which state: compared again when it was sent. */
  facts: string;
}

function archiveAt(file: string): Archive {
  const stats = statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stats?.isFile()) throw new DataBackupError(`${file} is not a file: --from names an archive.`);
  const { dev, ino, size, mtimeNs, ctimeNs } = stats;
  return { file, bytes: Number(size), facts: [dev, ino, size, mtimeNs, ctimeNs].join(':') };
}

/** What the archive holds. It is read whole, as a restore would, and must be one of an instance. */
async function manifestIn(file: string) {
  const manifest = await readArchive(file);
  if (manifest.version === 2) return manifest;
  throw new DataBackupError(
    `${file} holds the data alone, which does not bring a lost server back. Send an archive that ` +
      '`foliwake data backup --instance` made.',
  );
}

/** The archive, encrypted. It fails at the end when the file is not any more what was checked before. */
function encrypted({ file, facts }: Archive, recipients: readonly string[], signal: AbortSignal): Encrypted {
  const fd = openSync(file, 'r');
  try {
    const { output, done, stop } = encryptFile(fd, recipients, signal);
    const unchanged = done.then(() => {
      if (archiveAt(file).facts !== facts) throw new DataBackupError(`${file} changed while it was sent.`);
    });
    unchanged.catch(() => {});
    return { output, done: unchanged, stop };
  } finally {
    closeSync(fd); // `age` has its own handle on it
  }
}

interface Sending {
  settings: BackupSettings;
  bucket: BackupBucket;
  journal: Journal;
  archive: Archive;
  source: CopySource;
  patience: Patience;
  log: (line: string) => void;
  warn: (line: string) => void;
}

/** One copy in its two states, each with the time it was reached. */
interface Sent {
  uploaded: Copy;
  readBack: Copy;
}

/** Uploads the archive under a new name and reads it back. `onUploaded` hears of it in between. */
async function sendCopy(sending: Sending, kind: CopyKind, onUploaded: (copy: Copy) => Promise<unknown>): Promise<Sent> {
  const { settings, bucket, archive, source, patience: options, log, warn } = sending;
  const now = (): string => options.clock.now().toISOString();
  const file = encrypted(archive, settings.recipients, options.signal);
  const object = await bucket.upload(kind, file, archive.bytes, warn);
  const uploaded = { at: now(), ...source, ...object };
  await onUploaded(uploaded);
  log(`Uploaded: ${object.object} (${object.bytes} bytes, encrypted). Reading it back …`);
  await bucket.readBack(object);
  log(`Read back: ${object.object} is the file that was sent.`);
  return { uploaded, readBack: { ...uploaded, at: now() } };
}

/** The first good copy of a month is also kept below `monthly/`: a second upload of the same archive. */
async function sendMonthly(sending: Sending, daily: Copy): Promise<Copy> {
  const { journal, log } = sending;
  try {
    log('The first good copy of this month: sending it below monthly/ too.');
    const { readBack: monthly } = await sendCopy(sending, 'monthly', async () => {});
    await journal.everywhere({ monthly });
    return monthly;
  } catch (error) {
    const why = error instanceof Error ? error.message : 'unknown reason';
    throw new DataBackupError(
      `${daily.object} is a good copy and recorded, but the one of this month was not made: ${why} ` +
        `The next run tries it again. ${journal.problems}`.trimEnd(),
    );
  }
}

function tellFutureArchive({ source, patience: { clock }, warn }: Sending): void {
  if (!isInFuture(source.madeAt, clock.now())) return;
  warn(
    `The archive says it was made at ${source.madeAt}, which is in the future: check the clock of this computer. ` +
      'It does not take the place of a good copy with a real time.',
  );
}

const SITE_NOT_KNOWN =
  'This key may not look whether the bucket is the storage of a site. Make sure that none is stored in it.';

async function send(sending: Sending): Promise<SendSummary> {
  const { bucket, journal, patience: options, warn } = sending;
  tellFutureArchive(sending);
  if (!(await refuseSiteStorage(bucket))) warn(SITE_NOT_KNOWN);
  // Asked first: a wrong key or address is told before hours of upload.
  await bucket.recordOrTold(warn);
  options.signal.throwIfAborted();
  const { uploaded, readBack } = await sendCopy(sending, 'daily', (copy) => journal.onServer({ uploaded: copy }));
  const known = await journal.everywhere({ uploaded, readBack });
  // Without the record it is not known whether this month has a copy of its own.
  const isDue = known !== null && !hasMonthly(known, options.clock.now());
  const monthly = isDue ? await sendMonthly(sending, readBack) : null;
  if (journal.problems === '') return { copy: readBack, monthly };
  const good = `${readBack.object} is a good copy, it was read back`;
  throw new DataBackupError(`${good}; but it could not be recorded everywhere: ${journal.problems}`);
}

export async function sendBackup(request: SendRequest): Promise<SendSummary> {
  const { settingsFile, stateDir = null, log = () => {}, warn = log } = request;
  const settings = readBackupSettings(settingsFile);
  requireRecipients(settingsFile, settings);
  const state = stateDir === null ? null : new StateFile(stateDir, settings.instance);
  await requireAge();
  const options = patience(request.patience);
  const archive = archiveAt(request.archive);
  const manifest = await manifestIn(archive.file);
  refuseOwnStorage(settings.bucket, storagesOf(manifest.sites));
  const bucket = new BackupBucket(settings, options);
  const journal = new Journal(bucket, state, options.clock);
  const source = sourceOf(manifest);
  return send({ settings, bucket, journal, archive, source, patience: options, log, warn });
}
