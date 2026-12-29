// `foliwake data backup-fetch`: a copy from the bucket to a new private file, on whichever computer brings the server
// back. With the file of a private key it is decrypted on the way, and no encrypted file is left; without one it stays as
// it is. Only `age` reads that file. What is written lies in a private folder beside the target until it is whole; a run
// that was killed leaves that folder, and the next one for the same target removes it.
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  statfsSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';

import { FileLockBusy, withFileLock } from '../../../shared/file-lock.js';
import { moveToNew } from '../../../shared/publish-file.js';
import { DataBackupError, PRIVATE_FILE, PRIVATE_FOLDER } from '../data-files.js';
import { giveToOwnerOf } from '../owner.js';
import { decryptInto, requireAge } from './age.js';
import { BackupBucket } from './backup-bucket.js';
import type { ReadResult } from './object-reader.js';
import { isCopyName } from './names.js';
import { type Patience, patience } from './patience.js';
import type { Copy } from './record.js';
import { readBackupSettings } from './settings.js';

export interface FetchRequest {
  /** A name in the bucket, or `latest`: the last good copy. */
  object: string;
  settingsFile: string;
  /** A new file. */
  outFile: string;
  /** The file of the private key; null leaves the copy encrypted. */
  identityFile?: string | null;
  patience?: Partial<Patience>;
  log?: (line: string) => void;
}

export interface FetchSummary {
  object: string;
  file: string;
  isDecrypted: boolean;
  /** Of the object in the bucket. */
  bytes: number;
  sha256: string;
  /** Whether that hash is the one recorded for a good copy; null: none is recorded for this object. */
  isAsRecorded: true | null;
}

const LOCK = 'lock';
const PART = 'part';

interface Wanted {
  object: string;
  size: number;
  /** What is recorded of it. */
  copy: Copy | null;
}

async function newestOf(bucket: BackupBucket, log: (line: string) => void): Promise<string> {
  const newest = (await bucket.copies()).at(-1);
  if (!newest) throw new DataBackupError(`The bucket has no copy of the instance ${bucket.instance}.`);
  log(`No copy is recorded as read back. Taking the newest one by its name: ${newest.key}.`);
  return newest.key;
}

async function find(bucket: BackupBucket, asked: string, log: (line: string) => void): Promise<Wanted> {
  const record = await bucket.record();
  const object = asked === 'latest' ? (record?.readBack?.object ?? (await newestOf(bucket, log))) : asked;
  if (!isCopyName(bucket.instance, object)) {
    const form = `${bucket.instance}/daily/<time>-<hash>.tar.gz.age`;
    throw new DataBackupError(`${JSON.stringify(object)} is not the name of a copy: use latest, or ${form}.`);
  }
  const size = await bucket.sizeOf(object);
  if (size === null) throw new DataBackupError(`${object} is not in the bucket.`);
  const copies = [record?.readBack, record?.monthly, record?.rehearsed];
  return { object, size, copy: copies.find((copy) => copy?.object === object) ?? null };
}

const diskFull = (file: string): DataBackupError =>
  new DataBackupError(`The disk is full: the copy does not fit into ${path.dirname(file)}. Nothing was kept.`);

function checkRoom(file: string, size: number): void {
  const { bavail, bsize } = statfsSync(path.dirname(file));
  if (size > bavail * bsize) throw diskFull(file);
}

function write(fd: number, piece: Uint8Array): void {
  for (let at = 0; at < piece.length;) at += writeSync(fd, piece, at);
}

/** One piece into a program, at the pace it takes them. */
const feed = (input: Writable, piece: Uint8Array): Promise<void> =>
  new Promise((resolve, reject) => input.write(piece, (error) => (error ? reject(error) : resolve())));

type Read = (take: (piece: Uint8Array) => Promise<void>) => Promise<ReadResult>;

/** The object through `age` into the open file. When `age` stops, its reason is the one to tell. */
async function decrypted(read: Read, fd: number, identityFile: string, signal: AbortSignal): Promise<ReadResult> {
  const { input, done } = decryptInto(fd, identityFile, signal);
  input.on('error', () => {}); // told by the write that met it
  const failed = new Promise<never>((_, reject) => done.catch(reject));
  failed.catch(() => {});
  try {
    const got = await read((piece) => Promise.race([feed(input, piece), failed]));
    input.end();
    await done;
    return got;
  } catch (error) {
    input.destroy();
    const isBroken = (error as NodeJS.ErrnoException | null)?.code === 'EPIPE';
    if (isBroken) await done;
    throw error;
  }
}

async function into(part: string, read: Read, identityFile: string | null, signal: AbortSignal): Promise<ReadResult> {
  const fd = openSync(part, 'wx', PRIVATE_FILE);
  try {
    const got = identityFile
      ? await decrypted(read, fd, identityFile, signal)
      : await read(async (piece) => write(fd, piece));
    fsyncSync(fd);
    return got;
  } finally {
    closeSync(fd);
  }
}

/** Runs `work` with an empty private folder beside `file`, which one run at a time has; it is gone afterwards. */
async function withFolderBeside<T>(file: string, work: (folder: string) => Promise<T>): Promise<T> {
  const folder = path.join(path.dirname(file), `.${path.basename(file)}.fetching`);
  if (mkdirSync(folder, { recursive: true, mode: PRIVATE_FOLDER })) giveToOwnerOf(path.dirname(file), folder);
  chmodSync(folder, PRIVATE_FOLDER);
  const alone = async (): Promise<T> => {
    try {
      const left = readdirSync(folder).filter((name) => name !== LOCK);
      for (const name of left) rmSync(path.join(folder, name), { recursive: true, force: true });
      return await work(folder);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };
  try {
    return await withFileLock(path.join(folder, LOCK), alone, { waitMs: 0 });
  } catch (error) {
    if (error instanceof FileLockBusy) throw new DataBackupError(`Another run fetches a copy to ${file} right now.`);
    throw error;
  }
}

function checkFiles(outFile: string, identityFile: string | null): void {
  if (existsSync(outFile)) throw new DataBackupError(`${outFile} exists already.`);
  if (!statSync(path.dirname(outFile), { throwIfNoEntry: false })?.isDirectory()) {
    throw new DataBackupError(`${path.dirname(outFile)} is not a folder.`);
  }
  if (identityFile !== null && !statSync(identityFile, { throwIfNoEntry: false })?.isFile()) {
    throw new DataBackupError(`--identity ${identityFile} is not a file. It names the file of the private key of age.`);
  }
}

function assertAsRecorded({ object, size, copy }: Wanted, got: ReadResult): void {
  const isSame = copy ? got.bytes === copy.bytes && got.sha256 === copy.sha256 : got.bytes === size;
  if (isSame) return;
  throw new DataBackupError(`${object} is not the file that was recorded as a good copy. Nothing was kept.`);
}

export async function fetchBackup(request: FetchRequest): Promise<FetchSummary> {
  const { outFile, identityFile = null, log = () => {} } = request;
  checkFiles(outFile, identityFile);
  if (identityFile !== null) await requireAge();
  const options = patience(request.patience);
  const bucket = new BackupBucket(readBackupSettings(request.settingsFile), options);
  const wanted = await find(bucket, request.object, log);
  checkRoom(outFile, wanted.size);
  const got = await withFolderBeside(outFile, async (folder) => {
    const part = path.join(folder, PART);
    const read: Read = (take) => bucket.read(wanted.object, take);
    const result = await into(part, read, identityFile, options.signal).catch((error: NodeJS.ErrnoException) => {
      throw error.code === 'ENOSPC' ? diskFull(outFile) : error;
    });
    assertAsRecorded(wanted, result);
    giveToOwnerOf(path.dirname(outFile), part);
    moveToNew(part, outFile);
    return result;
  });
  const isDecrypted = identityFile !== null;
  return { object: wanted.object, file: outFile, isDecrypted, ...got, isAsRecorded: wanted.copy ? true : null };
}
