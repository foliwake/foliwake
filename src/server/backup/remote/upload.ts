// One encrypted file into the bucket, as a multipart upload: one part is held in memory at a time, and nothing can be seen
// under the name before all parts are joined. Whatever stops it, the upload is given up at the service; when even that is
// impossible (a killed process, a lost network), parts without a name remain there, which no reader sees as a copy and
// the bucket's rule for unfinished uploads removes.
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

import { MultipartUploadGone, type StoredPart } from '@foliwake/versioned-repository/store';

import { unlessAborted } from '../../../shared/idle-watch.js';
import { within } from '../../../shared/within.js';
import type { S3Store } from '../../../store/s3.js';
import { DataBackupError } from '../data-files.js';
import { type Encrypted, isEncrypted } from './age.js';
import { type CopyKind, objectName } from './names.js';
import { type Patience, patiently } from './patience.js';

const MIB = 1024 * 1024;
const SMALLEST_PART = 16 * MIB;
/** S3 takes 10,000; the encrypted file is a little larger than the archive. */
const MOST_PARTS = 9000;
/** A slow line must show progress within the timeout of a request, so a part goes out in small pieces. */
const PIECE = 256 * 1024;
const GIVE_UP_MS = 15_000;

/** The size of the parts of an archive: all alike, as some services ask, and few enough. */
export const partBytesFor = (archiveBytes: number): number =>
  Math.max(SMALLEST_PART, Math.ceil(archiveBytes / MOST_PARTS / MIB) * MIB);

export interface UploadRequest {
  store: S3Store;
  instance: string;
  kind: CopyKind;
  source: Encrypted;
  partBytes: number;
  patience: Patience;
  log: (line: string) => void;
}

/** What the bucket took. */
export interface Uploaded {
  object: string;
  bytes: number;
  sha256: string;
}

/** The stream in parts. Every part is in the one buffer: the next one is read when this one is done with. */
export async function* partsOf(source: Readable, buffer: Buffer): AsyncGenerator<Buffer> {
  let filled = 0;
  for await (const chunk of source as AsyncIterable<Buffer>) {
    for (let at = 0; at < chunk.length;) {
      if (filled === buffer.length) {
        yield buffer;
        filled = 0;
      }
      const copied = chunk.copy(buffer, filled, at);
      filled += copied;
      at += copied;
    }
  }
  if (filled > 0) yield buffer.subarray(0, filled);
}

function streamOf(part: Buffer, signal: AbortSignal): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (signal.aborted) return controller.error(signal.reason);
      if (at >= part.length) return controller.close();
      controller.enqueue(part.subarray(at, at + PIECE));
      at += PIECE;
    },
  });
}

class Upload {
  readonly #parts: StoredPart[] = [];
  readonly #hash = createHash('sha256');
  #bytes = 0;

  constructor(
    private readonly request: UploadRequest,
    private readonly object: string,
    private readonly id: string,
  ) {}

  async add(part: Buffer): Promise<void> {
    const { store, patience } = this.request;
    // The MD5: a bucket that locks each new object takes no part without a checksum header.
    const contentMd5 = createHash('md5').update(part).digest('base64');
    const declared = { bytes: part.length, sha256: createHash('sha256').update(part).digest('hex'), contentMd5 };
    const partNumber = this.#parts.length + 1;
    const send = () => store.putPart(this.object, this.id, partNumber, streamOf(part, patience.signal), declared);
    const { token } = await patiently(patience, () => unlessAborted(send(), patience.signal));
    this.#parts.push({ partNumber, token });
    this.#hash.update(part);
    this.#bytes += part.length;
  }

  /**
   * Joins the parts. An answer that was lost may stand for a join that was done: a later try then finds the name taken,
   * or the upload gone. Whether the object is ours is not guessed here: it is read back.
   */
  async finish(): Promise<Uploaded> {
    const { store, patience } = this.request;
    await patiently(patience, async (before) => {
      try {
        const { status } = await store.completeMultipartCreateOnly(this.object, this.id, this.#parts);
        if (status === 'created' || before > 0) return;
      } catch (error) {
        if (error instanceof MultipartUploadGone && before > 0) return;
        throw error;
      }
      throw new DataBackupError(`${this.object} is in the bucket already. It was not touched; run the command again.`);
    });
    return { object: this.object, bytes: this.#bytes, sha256: this.#hash.digest('hex') };
  }

  async giveUp(): Promise<void> {
    const { store, log } = this.request;
    const late = () => new Error('no answer');
    try {
      await within(GIVE_UP_MS, store.abortMultipart(this.object, this.id), late);
    } catch {
      log(
        'The unfinished upload could not be removed. It is no copy and has no name in the bucket; the rule of the ' +
          'bucket for unfinished uploads removes its parts.',
      );
    }
  }
}

async function begin(request: UploadRequest, start: Buffer): Promise<Upload> {
  if (!isEncrypted(start)) {
    throw new DataBackupError('`age` gave out something that is not encrypted by it. Nothing was sent.');
  }
  const { store, instance, kind, patience } = request;
  const object = objectName(instance, kind, patience.clock.now(), start);
  const { uploadId } = await patiently(patience, () => store.createMultipart(object));
  return new Upload(request, object, uploadId);
}

async function uploadParts(request: UploadRequest, parts: AsyncGenerator<Buffer>): Promise<Uploaded> {
  const { source, patience } = request;
  const first = await parts.next();
  if (first.done) {
    await source.done;
    throw new DataBackupError('`age` gave out nothing. Nothing was sent.');
  }
  const upload = await begin(request, first.value);
  try {
    for (let part: IteratorResult<Buffer> = first; !part.done; part = await parts.next()) await upload.add(part.value);
    // The output of a program that failed ends like that of one that is done.
    await source.done;
    patience.signal.throwIfAborted();
    return await upload.finish();
  } catch (error) {
    await upload.giveUp();
    throw error;
  }
}

/** Uploads all of `source` to a new object, or nothing. */
export async function uploadEncrypted(request: UploadRequest): Promise<Uploaded> {
  const parts = partsOf(request.source.output, Buffer.allocUnsafe(request.partBytes));
  try {
    return await uploadParts(request, parts);
  } finally {
    // Lets go of the output, which ends `age` when it still runs.
    await parts.return(undefined);
  }
}
