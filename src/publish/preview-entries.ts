// Preview entries compared with live ones (moved out of index.ts unchanged).
import { type ContentEntry, type ContentReleaseRecord, PREVIEW_PREFIX, entryDigest, findEntry } from './records.js';

// A preview entry with its media keys in live form (digests compare it with live entries).
export const asLiveEntry = (entry: ContentEntry): ContentEntry => ({
  ...entry,
  media: entry.media.map((key) => (key.startsWith(PREVIEW_PREFIX) ? key.slice(PREVIEW_PREFIX.length) : key)),
});

// Preview Markdown URLs: a copy of live entry L inherits the Markdown of the base preview's
// entry B of the same page only when B is at the same path, renders identically
// (entryDigest) and has the SAME source_digest — pageInputDigest covers the Markdown bytes,
// so B's Markdown provably fed L. Otherwise none (the `.md` URL reports it unavailable).
export function inheritedMarkdown(
  baseCr: ContentReleaseRecord,
  entryPath: string,
  liveEntry: ContentEntry,
  liveContract: number,
): ContentEntry['markdown'] | null {
  const found = findEntry(baseCr, liveEntry.page_id);
  if (!found || found.path !== entryPath || found.entry.markdown === undefined) return null;
  if (found.entry.source_digest !== liveEntry.source_digest) return null;
  if (entryDigest(asLiveEntry(found.entry), baseCr.html_contract) !== entryDigest(liveEntry, liveContract)) return null;
  return found.entry.markdown;
}
