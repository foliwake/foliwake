// The data files of one prepared entry (src/publish/snapshot-entry.ts): the `metadata.files` record, the media
// keys and the uploads of every data file the page links and of their companion files. Only on a page that links
// data files; any other entry gets nothing, so its metadata, media and digest stay as they were.
import type { PageDataFile } from '../content/page-data.js';
import type { PublishDataProvider, StoredFile } from '../files/publish-provider.js';
import { dataKey } from './data-keys.js';
import type { EntryDataFile, EntryStoredFile, KeyPrefix } from './records.js';
import type { PageResult } from '../content/page.js';
import type { Upload } from './snapshot.js';

export interface EntryData {
  /** `{ files }` on a page with data files; `{}` otherwise. */
  metadata: { files?: Record<string, EntryDataFile> };
  keys: string[];
  uploads: Upload[];
}

const NO_DATA: EntryData = { metadata: {}, keys: [], uploads: [] };

function storedRecord(stored: StoredFile, kind: string, type: string, bytes: number): EntryStoredFile {
  return { sha256: stored.sha256, ext: stored.ext, kind, type, bytes };
}

// A view of the provider's one stored copy, never a copy of the bytes: a file many pages link is held once.
function upload(prefix: KeyPrefix, stored: StoredFile, contentType: string): Upload {
  const { buffer, byteOffset, byteLength } = stored.bytes;
  const bytes = Buffer.from(buffer, byteOffset, byteLength);
  return { key: dataKey(prefix, stored.sha256, stored.ext), bytes, contentType };
}

// The record and uploads of one data file and its companions.
function oneFile(source: string, file: PageDataFile, provider: PublishDataProvider, prefix: KeyPrefix) {
  const stored = provider.stored(source);
  if (!stored) throw new Error(`entry data: ${source} was not described by the publish data provider`);
  const record: EntryDataFile = storedRecord(stored.file, file.kind, file.type, file.bytes);
  if (file.features !== undefined) record.features = file.features;
  const uploads = [upload(prefix, stored.file, file.type)];
  const companions: NonNullable<EntryDataFile['companions']> = [];
  for (const companion of file.companions) {
    const copy = stored.companions.get(companion.name);
    if (!copy) throw new Error(`entry data: companion ${companion.name} of ${source} has no stored copy`);
    companions.push({ name: companion.name, ...storedRecord(copy, companion.kind, companion.type, companion.bytes) });
    uploads.push(upload(prefix, copy, companion.type));
  }
  if (companions.length > 0) record.companions = companions;
  return { record, uploads };
}

/** The data of one page's entry; `provider` null: the site has no data setting (the page links none). */
export function entryDataOf(page: PageResult, provider: PublishDataProvider | null, prefix: KeyPrefix): EntryData {
  if (page.data === undefined || provider === null) return NO_DATA;
  const files: Record<string, EntryDataFile> = {};
  const uploads: Upload[] = [];
  for (const [source, file] of Object.entries(page.data)) {
    const one = oneFile(source, file, provider, prefix);
    files[source] = one.record;
    uploads.push(...one.uploads);
  }
  const keys = [...new Set(uploads.map((item) => item.key))].sort();
  return { metadata: { files }, keys, uploads: uniqueUploads(uploads) };
}

// One upload per key (two data files may share a companion's bytes).
function uniqueUploads(uploads: readonly Upload[]): Upload[] {
  return [...new Map(uploads.map((item) => [item.key, item])).values()];
}
