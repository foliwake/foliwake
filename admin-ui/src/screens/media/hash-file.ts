// A file as the catalog names it: its SHA-256, size and extension. The browser hashes only on a secure address.
import { ResumableSha256 } from '../../../../src/shared/resumable-sha256';
import { sha256Of } from '../../api/catalog-upload';
import type { StoredFile } from '../../api/media-types';
import { extensionOf } from './path-name';

export const canHash = (): boolean => globalThis.crypto?.subtle !== undefined;

export const HASH_NEEDS_HTTPS =
  'Uploading needs a secure address: open the dashboard over https, or on this computer as localhost.';

export async function storedFileOf(file: File): Promise<StoredFile> {
  return { sha256: await sha256Of(await file.arrayBuffer()), bytes: file.size, ext: extensionOf(file.name) };
}

/** A file up to this size is hashed by the browser itself, which takes only whole ones. */
const WHOLE_MAX = 16 * 1024 * 1024;
/** A piece takes some milliseconds, and between two of them the page answers to the person. */
const PIECE = 1024 * 1024;

export interface HashingFile {
  signal: AbortSignal;
  /** How much of the file was read, from 0 to 1. */
  onShare(share: number): void;
}

/** The SHA-256 of a file of any size, of which only a piece is in memory. */
export async function hashOf(file: File, { signal, onShare }: HashingFile): Promise<string> {
  signal.throwIfAborted();
  if (file.size <= WHOLE_MAX) return sha256Of(await file.arrayBuffer());
  const hash = new ResumableSha256();
  for (let at = 0; at < file.size; at += PIECE) {
    const piece = await file.slice(at, at + PIECE).arrayBuffer();
    // After the wait: one that was given up meanwhile tells nothing any more.
    signal.throwIfAborted();
    hash.update(new Uint8Array(piece));
    onShare(Math.min(1, (at + PIECE) / file.size));
  }
  return hash.hex();
}
