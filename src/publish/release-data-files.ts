// The release view of data files: each data file and each companion file of a content release's
// `metadata.files`, once by name, one row each. Read from the records alone; the bytes are at
// dataKey(sha256, ext) (data-keys.ts), or under `preview/` in previews older than shared media keys. For
// readers of a release that list its files (an asset view).
import type { ContentEntryMetadata, EntryDataFile } from './records.js';

/** One file of a release: what the entry records of it, flat. */
export interface ReleaseDataFile {
  /** Source-relative path, e.g. "data/troops.shp.zip". */
  name: string;
  kind: string;
  contentType: string;
  bytes: number;
  sha256: string;
  /** The stored copy's extension (its key is `media/<sha256>.<ext>`). */
  ext: string;
  /** The data file this one was prepared for, or null. */
  companionOf: string | null;
  /** How many features the data file holds (for a companion: its data file's); null: not a feature file. */
  features: number | null;
}

function filesOf(name: string, file: EntryDataFile): ReleaseDataFile[] {
  const features = file.features ?? null;
  const own = { name, kind: file.kind, contentType: file.type, bytes: file.bytes, sha256: file.sha256, ext: file.ext };
  const companions = (file.companions ?? []).map((companion) => ({
    name: companion.name,
    kind: companion.kind,
    contentType: companion.type,
    bytes: companion.bytes,
    sha256: companion.sha256,
    ext: companion.ext,
    companionOf: name,
    features,
  }));
  return [{ ...own, companionOf: null, features }, ...companions];
}

/** What the release view reads of a page entry: only its data records. */
export interface DataEntry {
  metadata: Pick<ContentEntryMetadata, 'files'>;
}

/** The data and companion files one page entry names (one row per file, in the entry's order). */
export function entryDataFiles(entry: DataEntry): ReleaseDataFile[] {
  return Object.entries(entry.metadata.files ?? {}).flatMap(([name, file]) => filesOf(name, file));
}

/** Every data and companion file of the release, sorted by name; a name two pages share is listed once. */
export function releaseDataFiles(release: { entries: Readonly<Record<string, DataEntry>> }): ReleaseDataFile[] {
  const byName = new Map<string, ReleaseDataFile>();
  for (const entry of Object.values(release.entries)) {
    for (const one of entryDataFiles(entry)) if (!byName.has(one.name)) byName.set(one.name, one);
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
