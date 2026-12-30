// `foliwake data backup-fetch`: a copy from the bucket to a new private file, on whichever computer brings the server
// back. With the file of a private key it is decrypted on the way, and no encrypted file is left; without one it stays
// as it is. Only `age` reads that file. What is written lies in a private folder of this run beside the target until it
// is whole (fetch-folder.ts).
import { closeSync, existsSync, fsyncSync, openSync, statSync, statfsSync, writeSync } from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';

import { moveToNew } from '../../../shared/publish-file.js';
import { DataBackupError, PRIVATE_FILE } from '../data-files.js';
import { giveToOwnerOf } from '../owner.js';
import { decryptInto, requireAge } from './age.js';
import { BackupBucket } from './backup-bucket.js';
import { leftBeside, withFolderBeside } from './fetch-folder.js';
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
  /** Told what somebody should know or look at. */
  warn?: (line: string) => void;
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

const PART = 'part';

interface Wanted {
  object: string;
  size: number;
  /** What is recorded of it. */
  copy: Copy | null;
}

async function newestOf(bucket: BackupBucket, warn: (line: string) => void): Promise<string> {
  const newest = (await bucket.copies()).at(-1);
  if (!newest) throw new DataBackupError(`The bucket has no copy of the instance ${bucket.instance}.`);
  warn(`No copy is recorded as read back. Taking the newest one by its name: ${newest.key}.`);
  return newest.key;
}

async function find(bucket: BackupBucket, asked: string, warn: (line: string) => void): Promise<Wanted> {
  const record = await bucket.recordOrTold(warn);
  const object = asked === 'latest' ? (record?.readBack?.object ?? (await newestOf(bucket, warn))) : asked;
  if (!isCopyName(bucket.instance, object)) {
    const form = `${bucket.instance}/daily/<time>-<hash>.tar.gz.age`;
    throw new DataBackupError(`${JSON.stringify(object)} is not the name of a copy: use latest, or ${form}.`);
  }
  const size = await bucket.sizeOf(object);
  if (size === null) throw new DataBackupError(`${object} is not in the bucket.`);
  const copies = [record?.readBack, record?.monthly, record?.rehearsed];
  return { object, size, copy: copies.find((copy) => copy?.object === object) ?? null };
}

function diskFull(file: string): DataBackupError {
  const left = leftBeside(file);
  const full = `The disk is full: the copy does not fit into ${path.dirname(file)}. Nothing of it was kept.`;
  return new DataBackupError(left ? `${full} ${left}` : full);
}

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

/** What a write meets when the program that reads it has ended. */
const CLOSED = new Set(['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED']);

/** The object through `age` into the open file. When `age` stops, its reason is the one to tell. */
async function decrypted(read: Read, fd: number, identityFile: string, signal: AbortSignal): Promise<ReadResult> {
  const { input, done } = decryptInto(fd, identityFile, signal);
  input.on('error', () => {}); // told by the write that met it
  try {
    const got = await read((piece) => feed(input, piece));
    input.end();
    await done;
    return got;
  } catch (error) {
    input.destroy();
    if (CLOSED.has((error as NodeJS.ErrnoException | null)?.code ?? '')) await done;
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

/** The whole file to its place, unless another one came there meanwhile. */
function putInPlace(part: string, outFile: string): void {
  giveToOwnerOf(path.dirname(outFile), part);
  try {
    moveToNew(part, outFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new DataBackupError(`${outFile} exists already: it came while the copy was fetched. It was not touched.`);
  }
}

export async function fetchBackup(request: FetchRequest): Promise<FetchSummary> {
  const { outFile, identityFile = null, warn = () => {} } = request;
  checkFiles(outFile, identityFile);
  if (identityFile !== null) await requireAge();
  const options = patience(request.patience);
  const bucket = new BackupBucket(readBackupSettings(request.settingsFile), options);
  const wanted = await find(bucket, request.object, warn);
  const left = leftBeside(outFile);
  if (left) warn(left);
  checkRoom(outFile, wanted.size);
  const read: Read = (take) => bucket.read(wanted.object, take);
  const got = await withFolderBeside(outFile, async (folder) => {
    const part = path.join(folder, PART);
    const result = await into(part, read, identityFile, options.signal);
    assertAsRecorded(wanted, result);
    putInPlace(part, outFile);
    return result;
  }).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'ENOSPC' ? diskFull(outFile) : error;
  });
  const isDecrypted = identityFile !== null;
  return { object: wanted.object, file: outFile, isDecrypted, ...got, isAsRecorded: wanted.copy ? true : null };
}
