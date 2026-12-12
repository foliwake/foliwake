// The release size limit of data files (site setting `files.maxReleaseBytes`): the bytes of every data file and
// companion file the composed release lists (`metadata.files`), each sha256 counted once. Nothing is read from the
// store. Checked before the first upload of a publish, a preview and a migration, and again on the composition of
// every attempt (a rebase): a refusal after an earlier attempt's uploads writes nothing further and commits
// nothing; the immutable objects that attempt wrote stay in the store, in no release.
import { megabytes } from '../files/limits.js';
import type { DataSettings } from '../files/kinds.js';
import { PublishError } from './errors.js';
import type { ContentEntry, ContentReleaseRecord, EntryStoredFile } from './records.js';
import type { PreparedEntry } from './snapshot.js';

const FIX = 'Remove or shrink a data file, or raise "files.maxReleaseBytes" in the site settings.';

// Every stored file of an entry's data: each data file and its companions.
function storedFilesOf(entry: ContentEntry): EntryStoredFile[] {
  return Object.values(entry.metadata.files ?? {}).flatMap((file) => [file, ...(file.companions ?? [])]);
}

/** The bytes of the data files of these entries, each sha256 once. */
export function releaseDataBytes(entries: Iterable<ContentEntry>): number {
  const sizes = new Map<string, number>();
  for (const entry of entries) for (const file of storedFilesOf(entry)) sizes.set(file.sha256, file.bytes);
  return [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
}

/** The refusal of `total` data bytes over the site's limit (PUBLISH_DATA_LIMIT). */
export function dataLimitError(total: number, maxReleaseBytes: number): PublishError {
  const sizes = `take ${megabytes(total)}; this site allows ${megabytes(maxReleaseBytes)}`;
  return new PublishError('PUBLISH_DATA_LIMIT', `The data files of this release ${sizes}. ${FIX}`);
}

/** Throws PublishError('PUBLISH_DATA_LIMIT') when the composed release's data files exceed the site's limit. */
export function refuseOversizedData(entries: Iterable<ContentEntry>, maxReleaseBytes: number): void {
  const total = releaseDataBytes(entries);
  if (total > maxReleaseBytes) throw dataLimitError(total, maxReleaseBytes);
}

/** The release a publish would make before its uploads: live, with each prepared page's entry in place. */
export function composedWithLive(live: Pick<ContentReleaseRecord, 'entries'>, prepared: readonly PreparedEntry[]) {
  const byPage = new Map(Object.values(live.entries).map((entry) => [entry.page_id, entry]));
  for (const { entry } of prepared) byPage.set(entry.page_id, entry);
  return byPage.values();
}

/** The publisher step: checks the limit of the site's data setting; does nothing on a site without one. */
export function dataLimit(settings: DataSettings | null) {
  function checkDataLimit(entries: Iterable<ContentEntry>): void {
    if (settings !== null) refuseOversizedData(entries, settings.maxReleaseBytes);
  }
  return { checkDataLimit };
}
