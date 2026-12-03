// Namespaced page IDs (content-source plugins contract): `<readable head>-<12 hex>`, the hash over the
// JSON-encoded pair [source ID, native ID]. The head is the native ID, or — when the plugin reported the
// item's document path at discovery (ItemDescriptor.path) — that path as the source's path mappings give
// it (listed-paths.ts). Only the hash tells two IDs apart; the head is for people.
import { createHash } from 'node:crypto';

import { ID_MAX_LENGTH } from '@foliwake/release-formats/constants';

/** Lowercase letters/digits joined by single hyphens; '' when nothing is left. */
function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Hex digits of the namespace hash in a namespaced page ID. */
export const NAMESPACE_HASH_LENGTH = 12;

/**
 * The namespaced page ID of (source, native ID): `<slug of head>-<12 hex of sha256(JSON [source, native])>`.
 * `head`: the readable part's text (default: the native ID); it never changes the hash.
 */
export function namespacedPageId(source: string, nativeId: string, head: string = nativeId): string {
  const hash = createHash('sha256').update(JSON.stringify([source, nativeId])).digest('hex').slice(0, NAMESPACE_HASH_LENGTH);
  const room = ID_MAX_LENGTH - NAMESPACE_HASH_LENGTH - 1;
  const readable = slug(head).slice(0, room).replace(/-+$/g, '') || 'page';
  return `${readable}-${hash}`;
}
