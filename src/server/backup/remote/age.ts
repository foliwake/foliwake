// The official `age` program, as a process of its own. It reads the archive itself and gives out encrypted bytes, so
// the engine never handles unencrypted ones on their way to a bucket. Its own messages are not passed on: one about a
// private key could quote it.
import { type ChildProcess, spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

import { DataBackupError } from '../data-files.js';

const MISSING =
  'The program `age` is not installed, and a backup is not sent without it. The Foliwake image has it; elsewhere ' +
  'install the package `age` of your system (https://age-encryption.org).';

/** What every file of `age` begins with. */
const HEADER = Buffer.from('age-encryption.org/v1\n');
const MAX_WORDS = 4096;
const VERSION_MS = 20_000;

type Stdio = 'ignore' | 'pipe' | number;

interface Run {
  child: ChildProcess;
  /** Ends when the process did: its exit code, and what it said. */
  ended: Promise<{ code: number | null; words: string }>;
}

function run(args: readonly string[], stdio: [Stdio, Stdio], signal?: AbortSignal): Run {
  // It needs nothing of this environment but where programs are.
  const env = { PATH: process.env.PATH };
  const child = spawn('age', [...args], { stdio: [...stdio, 'pipe'], env, ...(signal ? { signal } : {}) });
  let words = '';
  child.stderr!.on('data', (chunk: Buffer) => {
    if (words.length < MAX_WORDS) words += chunk.toString('latin1');
  });
  const ended = new Promise<{ code: number | null; words: string }>((resolve, reject) => {
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (signal?.aborted) reject(signal.reason as Error);
      else reject(new DataBackupError(error.code === 'ENOENT' ? MISSING : 'The program `age` could not be started.'));
    });
    child.once('close', (code) => resolve({ code, words }));
  });
  // Whoever reads the output meets its end first; the reason is asked for after it.
  ended.catch(() => {});
  return { child, ended };
}

const isDiskFull = (words: string): boolean => /no space left|quota exceeded/i.test(words);

/** Refuses when the program is missing, before any work that would need it. */
export async function requireAge(): Promise<void> {
  const signal = AbortSignal.timeout(VERSION_MS);
  const broken = new DataBackupError('The program `age` does not work here (`age --version` failed).');
  const { code } = await run(['--version'], ['ignore', 'ignore'], signal).ended.catch((error: unknown) => {
    throw signal.aborted ? broken : error;
  });
  if (code !== 0) throw broken;
}

/** An encrypted file on its way. `done` fails when the output is not all of it. */
export interface Encrypted {
  output: Readable;
  done: Promise<void>;
  /** Ends the program if it still runs. */
  stop(): void;
}

/** Encrypts the open file `fd`, from its present place to its end, for all of `recipients`. */
export function encryptFile(fd: number, recipients: readonly string[], signal?: AbortSignal): Encrypted {
  const args = ['--encrypt', ...recipients.flatMap((recipient) => ['--recipient', recipient])];
  const { child, ended } = run(args, [fd, 'pipe'], signal);
  const done = ended.then(({ code }) => {
    if (code !== 0) throw new DataBackupError('`age` did not encrypt the archive: check the recipients, and the file.');
  });
  done.catch(() => {});
  return { output: child.stdout!, done, stop: () => void child.kill() };
}

/** Whether these first bytes are those of an encrypted file: nothing else may be sent. */
export function isEncrypted(start: Uint8Array): boolean {
  return Buffer.from(start.buffer, start.byteOffset, Math.min(start.length, HEADER.length)).equals(HEADER);
}

/** A file being decrypted: what is written to `input` arrives in the file that the caller opened. */
export interface Decrypting {
  input: Writable;
  done: Promise<void>;
}

function decryptionFailure(words: string): DataBackupError {
  if (isDiskFull(words)) return Object.assign(new DataBackupError('The disk is full.'), { code: 'ENOSPC' });
  if (/no identity matched/i.test(words)) {
    return new DataBackupError('This private key does not open the copy: it was encrypted for other recipients.');
  }
  return new DataBackupError(
    'The copy could not be decrypted: the file of the private key is not one of `age`, or the copy is damaged.',
  );
}

/** Decrypts into the open file `fd` with the private key in `identityFile`, which only `age` itself reads. */
export function decryptInto(fd: number, identityFile: string, signal?: AbortSignal): Decrypting {
  const { child, ended } = run(['--decrypt', '--identity', identityFile], ['pipe', fd], signal);
  const done = ended.then(({ code, words }) => {
    if (code !== 0) throw decryptionFailure(words);
  });
  done.catch(() => {});
  return { input: child.stdin!, done };
}
