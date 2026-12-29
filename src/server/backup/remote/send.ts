// `foliwake data backup-send`: an archive of an instance, encrypted, into a bucket of its own. In this order, so that each
// word is true when it is said: the archive is read whole and must be one that a restore takes; it is encrypted and
// uploaded; the object is read back and compared; only then the record of the last good copy names it.
import { closeSync, openSync, statSync } from 'node:fs';

import { readArchive } from '../archive-reader.js';
import { DataBackupError } from '../data-files.js';
import { type Encrypted, encryptFile, requireAge } from './age.js';
import { BackupBucket } from './backup-bucket.js';
import type { CopyKind } from './names.js';
import { refuseOwnStorage, storagesOf } from './own-storage.js';
import { type Patience, patience } from './patience.js';
import {
  type Copy,
  type CopyRecord,
  type CopySource,
  emptyRecord,
  hasMonthly,
  isInFuture,
  newerCopy,
  sourceOf,
} from './record.js';
import { type BackupSettings, readBackupSettings, requireRecipients } from './settings.js';
import { StateFile } from './state-file.js';
import { partBytesFor } from './upload.js';

export interface SendRequest {
  archive: string;
  settingsFile: string;
  /** The folder of the state file; null: none is written. */
  stateDir?: string | null;
  patience?: Partial<Patience>;
  log?: (line: string) => void;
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
    const { output, done } = encryptFile(fd, recipients, signal);
    const unchanged = done.then(() => {
      if (archiveAt(file).facts !== facts) throw new DataBackupError(`${file} changed while it was sent.`);
    });
    unchanged.catch(() => {});
    return { output, done: unchanged };
  } finally {
    closeSync(fd); // `age` has its own handle on it
  }
}

interface Sending {
  settings: BackupSettings;
  bucket: BackupBucket;
  state: StateFile | null;
  archive: Archive;
  source: CopySource;
  patience: Patience;
  log: (line: string) => void;
}

/** One copy in its two states, each with the time it was reached. */
interface Sent {
  uploaded: Copy;
  readBack: Copy;
}

/** Uploads the archive under a new name and reads it back. `onUploaded` hears of it in between. */
async function sendCopy(sending: Sending, kind: CopyKind, onUploaded: (copy: Copy) => void): Promise<Sent> {
  const { settings, bucket, archive, source, patience: options, log } = sending;
  const now = (): string => options.clock.now().toISOString();
  const file = encrypted(archive, settings.recipients, options.signal);
  const object = await bucket.upload(kind, file, partBytesFor(archive.bytes), log);
  const uploaded = { at: now(), ...source, ...object };
  onUploaded(uploaded);
  log(`Uploaded: ${object.object} (${object.bytes} bytes, encrypted). Reading it back …`);
  await bucket.readBack(object);
  log(`Read back: ${object.object} is the file that was sent.`);
  return { uploaded, readBack: { ...uploaded, at: now() } };
}

const withGood =
  ({ uploaded, readBack }: Sent, now: Date) =>
  (known: CopyRecord): CopyRecord => ({ ...known, uploaded, readBack: newerCopy(known.readBack, readBack, now) });

/** Records the good copy in the state file and in the bucket; the record of the bucket, which both have then. */
async function recordGood({ bucket, state, patience: { clock } }: Sending, sent: Sent): Promise<CopyRecord> {
  const change = withGood(sent, clock.now());
  try {
    state?.change(change);
    const known = await bucket.changeRecord((present) => change(present ?? emptyRecord(bucket.instance)));
    state?.change((local) => ({ ...local, monthly: known.monthly, rehearsed: known.rehearsed }));
    return known;
  } catch (error) {
    const why = error instanceof Error ? error.message : 'unknown reason';
    const { object } = sent.readBack;
    throw new DataBackupError(`${object} is a good copy, it was read back; but it could not be recorded: ${why}`);
  }
}

/** The first good copy of a month is also kept below `monthly/`: a second upload of the same archive. */
async function sendMonthly(sending: Sending, daily: Copy): Promise<Copy> {
  const { bucket, state, log } = sending;
  try {
    log('The first good copy of this month: sending it below monthly/ too.');
    const { readBack: copy } = await sendCopy(sending, 'monthly', () => {});
    await bucket.changeRecord((known) => ({ ...(known ?? emptyRecord(bucket.instance)), monthly: copy }));
    state?.change((known) => ({ ...known, monthly: copy }));
    return copy;
  } catch (error) {
    const why = error instanceof Error ? error.message : 'unknown reason';
    throw new DataBackupError(
      `${daily.object} is a good copy and recorded, but the one of this month was not made: ${why} ` +
        'The next run tries it again.',
    );
  }
}

function tellFutureArchive({ source, patience: { clock }, log }: Sending): void {
  if (!isInFuture(source.madeAt, clock.now())) return;
  log(`The archive says it was made at ${source.madeAt}, which is in the future: check the clock of this computer.`);
}

async function send(sending: Sending): Promise<SendSummary> {
  const { bucket, state, patience: options } = sending;
  tellFutureArchive(sending);
  // Asked first: a wrong key or address is told before hours of upload.
  await bucket.record();
  options.signal.throwIfAborted();
  const sent = await sendCopy(sending, 'daily', (uploaded) => state?.change((known) => ({ ...known, uploaded })));
  const known = await recordGood(sending, sent);
  const copy = sent.readBack;
  const monthly = hasMonthly(known, options.clock.now()) ? null : await sendMonthly(sending, copy);
  return { copy, monthly };
}

export async function sendBackup(request: SendRequest): Promise<SendSummary> {
  const { settingsFile, stateDir = null, log = () => {} } = request;
  const settings = readBackupSettings(settingsFile);
  requireRecipients(settingsFile, settings);
  const state = stateDir === null ? null : new StateFile(stateDir, settings.instance);
  await requireAge();
  const options = patience(request.patience);
  const archive = archiveAt(request.archive);
  const manifest = await manifestIn(archive.file);
  refuseOwnStorage(settings.bucket, storagesOf(manifest.sites));
  const bucket = new BackupBucket(settings, options);
  return send({ settings, bucket, state, archive, source: sourceOf(manifest), patience: options, log });
}
