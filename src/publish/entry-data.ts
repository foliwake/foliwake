// The data files of one prepared entry (src/publish/snapshot-entry.ts): the `metadata.files` record, the media
// keys and the uploads of every data file the page links and of their companion files. Only on a page that links
// data files; any other entry gets nothing, so its metadata, media and digest stay as they were.
import type { PageDataFile } from '../content/page-data.js';
import type { PublishDataProvider, StoredData, StoredFile } from '../files/publish-provider.js';
import { dataKey } from './data-keys.js';
import type { EntryDataFile, EntryStoredFile } from './records.js';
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

// The upload streams the provider's one pinned file: no page holds the bytes, however many link it. A pointer's
// blob is already in the store (the provider found it there): nothing to upload, only its key to list.
function uploadsOf(stored: StoredFile, contentType: string): Upload[] {
  if (stored.path === null) return [];
  const file = { path: stored.path, bytes: stored.size, sha256: stored.sha256 };
  return [{ key: dataKey(stored.sha256, stored.ext), file, contentType }];
}

// The data file's own record; `pointer: true` only from the provider's own resolution (file-layer §3), never
// from anything a client sends.
function fileRecord(stored: StoredData, file: PageDataFile): EntryDataFile {
  const record: EntryDataFile = storedRecord(stored.file, file.kind, file.type, file.bytes);
  if (file.features !== undefined) record.features = file.features;
  if (stored.pointer) record.pointer = true;
  return record;
}

// The record, uploads and keys of one data file and its companions.
function oneFile(source: string, file: PageDataFile, provider: PublishDataProvider) {
  const stored = provider.stored(source);
  if (!stored) throw new Error(`entry data: ${source} was not described by the publish data provider`);
  const record = fileRecord(stored, file);
  const keys = [dataKey(stored.file.sha256, stored.file.ext)];
  const uploads = uploadsOf(stored.file, file.type);
  const companions: NonNullable<EntryDataFile['companions']> = [];
  for (const companion of file.companions) {
    const copy = stored.companions.get(companion.name);
    if (!copy) throw new Error(`entry data: companion ${companion.name} of ${source} has no stored copy`);
    companions.push({ name: companion.name, ...storedRecord(copy, companion.kind, companion.type, companion.bytes) });
    keys.push(dataKey(copy.sha256, copy.ext));
    uploads.push(...uploadsOf(copy, companion.type));
  }
  if (companions.length > 0) record.companions = companions;
  return { record, uploads, keys };
}

/** The data of one page's entry; `provider` null: the site has no data setting (the page links none). */
export function entryDataOf(page: PageResult, provider: PublishDataProvider | null): EntryData {
  if (page.data === undefined || provider === null) return NO_DATA;
  const files: Record<string, EntryDataFile> = {};
  const uploads: Upload[] = [];
  const listed: string[] = [];
  for (const [source, file] of Object.entries(page.data)) {
    const one = oneFile(source, file, provider);
    files[source] = one.record;
    uploads.push(...one.uploads);
    listed.push(...one.keys);
  }
  const keys = [...new Set(listed)].sort();
  return { metadata: { files }, keys, uploads: uniqueUploads(uploads) };
}

// One upload per key (two data files may share a companion's bytes).
function uniqueUploads(uploads: readonly Upload[]): Upload[] {
  return [...new Map(uploads.map((item) => [item.key, item])).values()];
}
