// A file as the catalog names it: its SHA-256, size and extension. The browser hashes only on a secure address.
import type { StoredFile } from '../../api/media-types';
import { extensionOf } from './path-name';

export const canHash = (): boolean => globalThis.crypto?.subtle !== undefined;

export const HASH_NEEDS_HTTPS =
  'Uploading needs a secure address: open the dashboard over https, or on this computer as localhost.';

export async function storedFileOf(file: File): Promise<StoredFile> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { sha256, bytes: file.size, ext: extensionOf(file.name) };
}
