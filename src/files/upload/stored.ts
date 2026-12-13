// Whether a declared file is already stored and may be relied on (file-layer §6.1 `present`): the object exists with
// the declared size, and a validation receipt says its bytes passed the format's current check. An object without
// one is checked now, reading only what the format's check reads (its head, or the whole file of a `whole` format,
// at most WHOLE_VALIDATION_MAX), and the receipt is written. The object's SHA-256 is not read again: this engine
// writes `media/<sha256>.<ext>` only create-only, from bytes it hashed (upload-session.ts, "head first"); with
// FOLIWAKE_VERIFY_EXISTING=1 it is read and hashed as well.
import { checkStoredStream } from '@foliwake/versioned-repository/store';

import type { Store } from '../../store/types.js';
import { bytesReader, bytesToCheck } from '../byte-reader.js';
import type { DeclaredFile, Refusal } from './declared.js';
import { hasReceipt, writeReceipt } from './receipts.js';

/** What the store has of a declared file. */
export type StoredState = { status: 'present' } | { status: 'missing' } | { status: 'refused'; refusal: Refusal };

const DIFFERENT: Refusal = {
  code: 'FILE_STORED_DIFFERENT',
  message: 'The store holds an object under this hash with another size; report it to the operator.',
};

/** The object's size, or null when it is missing (a store without `head` is read whole). */
async function storedSize(store: Store, key: string): Promise<number | null> {
  if (store.head) {
    const found = await store.head(key);
    return found.status === 'ok' ? found.size : null;
  }
  const found = await store.get(key);
  return found.status === 'ok' ? found.body.byteLength : null;
}

// Collects the first `length` bytes of a stream, then stops reading it.
async function leadingOf(stream: ReadableStream<Uint8Array>, length: number): Promise<Buffer> {
  const reader = stream.getReader();
  const pieces: Uint8Array[] = [];
  let have = 0;
  try {
    while (have < length) {
      const { done, value } = await reader.read();
      if (done) break;
      pieces.push(value);
      have += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(pieces).subarray(0, length);
}

/** The first `length` bytes of a stored object (a range where the store honours one). */
export async function readLeading(store: Store, key: string, length: number): Promise<Buffer> {
  if (length === 0) return Buffer.alloc(0);
  if (!store.getStream) {
    const found = await store.get(key);
    return found.status === 'ok' ? found.body.subarray(0, length) : Buffer.alloc(0);
  }
  const found = await store.getStream(key, { range: `bytes=0-${length - 1}` });
  return found.status === 'ok' ? leadingOf(found.stream, length) : Buffer.alloc(0);
}

/** The format's check over the stored object: null when it passes, else why not. */
async function checkStored(store: Store, file: DeclaredFile, verifyExisting: boolean): Promise<Refusal | null> {
  const needed = bytesToCheck(file.format, file.bytes);
  const loaded = await readLeading(store, file.key, needed);
  if (loaded.length !== needed) return DIFFERENT;
  const checked = file.format.check(bytesReader(loaded, file.bytes), 'The stored file');
  if (!checked.ok) return { code: checked.code, message: checked.message };
  if (!verifyExisting) return null;
  const read = await checkStoredStream(store, file.key, `sha256:${file.sha256}`);
  return read.status === 'same' ? null : DIFFERENT;
}

/** What the store has of `file`; a stored object checked now gets its receipt. */
export async function storedState(store: Store, file: DeclaredFile, verifyExisting: boolean): Promise<StoredState> {
  const size = await storedSize(store, file.key);
  if (size === null) return { status: 'missing' };
  if (size !== file.bytes) return { status: 'refused', refusal: DIFFERENT };
  if (!verifyExisting && (await hasReceipt(store, file))) return { status: 'present' };
  const problem = await checkStored(store, file, verifyExisting);
  if (problem) return { status: 'refused', refusal: problem };
  await writeReceipt(store, file);
  return { status: 'present' };
}
