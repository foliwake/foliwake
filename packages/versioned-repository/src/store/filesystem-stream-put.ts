// putStreamCreateOnly of the filesystem store (filesystem.ts; streaming put contract, file-layer §6.2).
//
// The body is the guarded stream of stream-body.ts: it ends only with the declared size and SHA-256. A body up to
// one chunk (CHUNK_BYTES) is stored in its row, exactly as putCreateOnly stores it. A larger one is written as
// chunks (filesystem-chunks.ts), each in its own short transaction so no write lock is held while the body
// arrives; none of them is visible. The object becomes visible in one transaction that writes its row and its
// `streamed` row, only when the key is still absent. Chunks of a body that does not become visible are deleted.
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { StoreError } from './errors.js';
import { CHUNK_BYTES, CHUNKS_DDL, type ChunkTables, STREAMED_DDL } from './filesystem-chunks.js';
import { sqliteMessage } from './filesystem-reads.js';
import { SCHEMA_WITH_CHUNKS } from './filesystem-schema.js';
import { type GuardedBody, guardedBody, readGuarded } from './stream-body.js';
import type { PutCreateOnlyResult, StreamPutOptions } from './types.js';

/** What a streamed write needs of its store. */
export interface StreamPutContext {
  db: DatabaseSync;
  chunks: ChunkTables;
  exists(key: string): boolean;
  /** One create-only transaction (filesystem.ts transaction(): faults, rollback, ambiguous COMMIT). */
  createOnly(key: string, decide: () => { result: PutCreateOnlyResult; wrote: boolean }): PutCreateOnlyResult;
  /** Writes a row (inside createOnly); `sha256` given: a streamed object's row, without its bytes. Its token. */
  writeRow(key: string, bytes: Uint8Array, contentType: string, sha256?: string): string;
}

/** Runs `write` in a short write transaction; a failure is StoreError('unavailable') (rolled back, not applied). */
function shortWrite(db: DatabaseSync, what: string, write: () => void): void {
  try {
    db.exec('BEGIN IMMEDIATE');
    write();
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // No transaction left to roll back.
    }
    throw new StoreError('unavailable', `${what} was not applied (${sqliteMessage(error)})`, { cause: error });
  }
}

/** Adds the schema 2 tables once (another process may add them first). */
function addChunkTables({ db, chunks }: StreamPutContext): void {
  if (chunks.present()) return;
  shortWrite(db, 'adding the tables of streamed objects', () => {
    if (chunks.present()) return;
    db.exec(`${CHUNKS_DDL}; ${STREAMED_DDL}; UPDATE meta SET schema = ${SCHEMA_WITH_CHUNKS};`);
  });
}

/** Gathers pieces of any size into chunks of CHUNK_BYTES in one staging buffer; `flush` takes each full chunk. */
class ChunkStaging {
  private readonly buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  private filled = 0;

  constructor(private readonly flush: (chunk: Buffer) => void) {}

  add(piece: Uint8Array): void {
    for (let offset = 0; offset < piece.byteLength;) {
      const taken = Math.min(CHUNK_BYTES - this.filled, piece.byteLength - offset);
      this.buffer.set(piece.subarray(offset, offset + taken), this.filled);
      this.filled += taken;
      offset += taken;
      if (this.filled === CHUNK_BYTES) this.end();
    }
  }

  /** Flushes what is staged (the last chunk may be shorter). */
  end(): void {
    if (this.filled > 0) this.flush(this.buffer.subarray(0, this.filled));
    this.filled = 0;
  }
}

/** The key of a write, and who is told of the bytes the database has taken (types.ts StreamPutOptions). */
interface Written {
  key: string;
  onWritten: StreamPutOptions['onWritten'];
}

/** Writes the guarded body as chunks of CHUNK_BYTES under `blob`; the last one may be shorter. */
async function writeChunks(
  context: StreamPutContext,
  blob: string,
  guarded: GuardedBody,
  { key, onWritten }: Written,
): Promise<void> {
  let n = 0;
  const staging = new ChunkStaging((bytes) => {
    const index = n++;
    const what = `putStreamCreateOnly ${key} chunk ${index}`;
    shortWrite(context.db, what, () => context.chunks.insertChunk(blob, index, bytes));
    onWritten?.(bytes.byteLength);
  });
  for await (const piece of guarded.stream) staging.add(piece);
  staging.end();
}

/** Deletes the chunks of a body that did not become visible; a failure leaves them to the next sweep. */
function dropChunks({ db, chunks }: StreamPutContext, blob: string): void {
  try {
    shortWrite(db, 'dropping unused chunks', () => chunks.dropBlob(blob));
  } catch {
    // Left for sweepAbandoned (filesystem-chunks.ts).
  }
}

/** Deletes old chunks of bodies that never became visible; best effort, never fails the write. */
function sweepAbandoned({ db, chunks }: StreamPutContext): void {
  try {
    shortWrite(db, 'sweeping abandoned chunks', () => chunks.sweepAbandoned(Date.now()));
  } catch {
    // Tried again by the next streamed write.
  }
}

/** A body of one chunk or less: read whole and stored in its row. */
async function putInRow(context: StreamPutContext, guarded: GuardedBody, { key, onWritten }: Written) {
  const { contentType = 'application/octet-stream' } = guarded.declared;
  const bytes = await readGuarded(guarded);
  const result = context.createOnly(key, () => {
    if (context.exists(key)) return { result: { status: 'exists' }, wrote: false };
    return { result: { status: 'created', token: context.writeRow(key, bytes, contentType) }, wrote: true };
  });
  if (result.status === 'created') onWritten?.(bytes.byteLength);
  return result;
}

// Chunks of this write were swept while it ran (it paused longer than ABANDONED_CHUNKS_MS, or the clock jumped).
const chunksGone = (key: string) =>
  new StoreError('unavailable', `putStreamCreateOnly ${key}: chunks of the body were removed while it was written`);

/** Whether `blob` became the body of `key` after all (a failure reported after COMMIT); unknown counts as yes. */
function madeVisible({ chunks }: StreamPutContext, key: string, blob: string): boolean {
  try {
    return chunks.streamedBody(key)?.blob === blob;
  } catch {
    return true; // left to the sweep, which never deletes the chunks of a visible object
  }
}

/** A larger body: chunks first, then the rows that make it visible. */
async function putChunked(context: StreamPutContext, guarded: GuardedBody, written: Written) {
  const { key } = written;
  const { bytes, sha256 } = guarded.declared;
  addChunkTables(context);
  sweepAbandoned(context);
  const blob = randomBytes(16).toString('hex');
  const contentType = guarded.declared.contentType ?? 'application/octet-stream';
  let visible = false;
  try {
    await writeChunks(context, blob, guarded, written);
    const result = context.createOnly(key, () => {
      if (context.exists(key)) return { result: { status: 'exists' }, wrote: false };
      if (!context.chunks.isWhole(blob, bytes)) throw chunksGone(key);
      const token = context.writeRow(key, new Uint8Array(0), contentType, sha256);
      context.chunks.insertStreamed(key, { blob, size: bytes });
      return { result: { status: 'created', token }, wrote: true };
    });
    visible = result.status === 'created';
    return result;
  } catch (error) {
    visible = madeVisible(context, key, blob);
    throw error;
  } finally {
    if (!visible) dropChunks(context, blob);
  }
}

/** The store's putStreamCreateOnly. */
export async function streamPut(
  context: StreamPutContext,
  key: string,
  body: ReadableStream<Uint8Array>,
  options: StreamPutOptions,
): Promise<PutCreateOnlyResult> {
  const guarded = guardedBody(body, options, `putStreamCreateOnly ${key}`);
  try {
    if (context.exists(key)) {
      await guarded.abandon();
      return { status: 'exists' };
    }
    const written: Written = { key, onWritten: options.onWritten };
    const put = guarded.declared.bytes <= CHUNK_BYTES ? putInRow : putChunked;
    return await put(context, guarded, written);
  } catch (error) {
    await guarded.abandon(error);
    throw error;
  }
}
