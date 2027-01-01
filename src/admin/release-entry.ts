// The entry of one page in a channel's content release, as the dashboard reads it: lenient, since a record that an
// engine of another version wrote must still be shown.
import { isObject } from './config-file.js';

export interface Entry {
  page_id: string;
  body: string;
  /** The other version of a page with closed blocks, as the record has it; absent on every other page. */
  full?: unknown;
  metadata: unknown;
  media: string[];
  /** Digest of the page's source: equal on both channels when the text is the same (null: not recorded). */
  source_digest: string | null;
}

/** The media keys of an entry without the prefix of its channel. */
function mediaOf(media: unknown, prefix: string): string[] {
  if (!Array.isArray(media)) return [];
  const keys = media.filter((key): key is string => typeof key === 'string');
  return keys.map((key) => (key.startsWith(prefix) ? key.slice(prefix.length) : key));
}

/** The entry a record holds; null when it names no page. */
export function entryOf(raw: unknown, prefix: string): Entry | null {
  if (!isObject(raw) || typeof raw.page_id !== 'string') return null;
  return {
    page_id: raw.page_id,
    body: String(raw.body),
    ...(raw.full === undefined ? {} : { full: raw.full }),
    metadata: raw.metadata ?? null,
    media: mediaOf(raw.media, prefix),
    source_digest: typeof raw.source_digest === 'string' ? raw.source_digest : null,
  };
}

const renderingOf = ({ body, full, metadata, media }: Entry): string => JSON.stringify({ body, full, metadata, media });

export const sameEntry = (a: Entry, b: Entry): boolean => renderingOf(a) === renderingOf(b);
