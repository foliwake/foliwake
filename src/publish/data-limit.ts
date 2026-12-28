// The size limits of a release's data files: each data file within its kind's limit on the site (an entry made
// under a higher limit, such as a reviewed preview, can meet a lowered one), and the bytes of every data file and
// companion file the composed release lists (`metadata.files`) that travelled inside the snapshot (no `pointer:
// true`, file-layer §3), each sha256 counted once, within `files.maxReleaseBytes`. Nothing is read from the store.
// Checked before the first upload of a publish, a preview and a migration, and again on the composition of every
// attempt (a rebase), with the delivery ceiling (delivery-ceiling.ts): a refusal after an earlier attempt's uploads
// writes nothing further and commits nothing; the immutable objects that attempt wrote stay in the store, in no
// release.
import { DATA_KINDS, type DataSettings, type FileKind, fileKindById } from '../files/kinds.js';
import {
  DEFAULT_FILE_CEILINGS,
  DEFAULT_RELEASE_CEILING_BYTES,
  type FileCeilings,
  ceilingOf,
  kindLimitOf,
  limitOf,
  raiseText,
  sizeText,
} from '../files/size-limits.js';
import type { DeliveryCeiling } from '../sites/delivery-ceiling.js';
import { type LinkedFile, linkedFilesOf, splitFiles } from './catalog-files.js';
import { refuseUndeliverable } from './delivery-ceiling.js';
import { PublishError } from './errors.js';
import type { ContentEntry, ContentReleaseRecord, EntryStoredFile } from './records.js';
import type { PreparedEntry } from './snapshot.js';

type ReleaseSettings = Pick<DataSettings, 'maxReleaseBytes' | 'releaseCeilingBytes' | 'settingName' | 'limits'>;

// Every stored file of an entry's data that travelled inside the snapshot: each data file not recorded as
// `pointer: true` (file-layer §3, slice 4d), and every companion (companions follow their own path, never a pointer).
// Files of the media catalog never travel in a snapshot (media-catalog.md §7.2).
function inlineFilesOf(entry: ContentEntry): EntryStoredFile[] {
  return splitFiles(entry).own.flatMap(([, file]) => {
    const own = file.pointer === true ? [] : [file];
    return [...own, ...(file.companions ?? [])];
  });
}

/**
 * The bytes of the data files of these entries that travelled inside the snapshot, each sha256 once. A
 * pointer-backed file is bounded by its kind's limit only (and, from slice 10a-1, by `maxSiteBytes`).
 */
export function releaseDataBytes(entries: Iterable<ContentEntry>): number {
  const sizes = new Map<string, number>();
  for (const entry of entries) for (const file of inlineFilesOf(entry)) sizes.set(file.sha256, file.bytes);
  return [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
}

/** Files behind a pointer do not count against `maxReleaseBytes` (file-layer §3). */
const POINTER_HINT = 'A large file can go behind a pointer instead: `foliwake asset add <file>`.';

// How to get past the release limit: raise it while the installation allows, otherwise make the files smaller.
function releaseFix(settings: ReleaseSettings): string {
  const shrink = 'Remove or shrink a data file';
  const ceiling = settings.releaseCeilingBytes ?? DEFAULT_RELEASE_CEILING_BYTES;
  const limit = settings.maxReleaseBytes >= ceiling ? `; this installation allows at most ${sizeText(ceiling)}` : '';
  const raise = limit === '' ? `, or ${raiseText(settings, 'files.maxReleaseBytes', ceiling)}` : '';
  return `${shrink}${limit}${raise}. ${POINTER_HINT}`;
}

/** The refusal of `total` data bytes over the site's release limit (PUBLISH_DATA_LIMIT). */
export function dataLimitError(total: number, settings: ReleaseSettings): PublishError {
  const sizes = `take ${sizeText(total)}; this site allows ${sizeText(settings.maxReleaseBytes)}`;
  return new PublishError('PUBLISH_DATA_LIMIT', `The data files of this release ${sizes}. ${releaseFix(settings)}`);
}

// How to get a file past its kind's limit: raise the limit while the ceiling allows, otherwise replace the file.
function fileFix(kind: FileKind, settings: ReleaseSettings): string {
  const limit = limitOf(kind, settings);
  if (limit.maxBytes >= limit.ceilingBytes) {
    return `Replace the file; this installation allows at most ${sizeText(limit.ceilingBytes)} per ${kind.id} file.`;
  }
  return `Replace the file, or ${raiseText(settings, `files.limits.${kind.id}.maxBytes`, limit.ceilingBytes)}.`;
}

// The first data file of these entries over its kind's limit on the site, as a refusal; null when all fit. A file of
// the media catalog was held to a limit when it was uploaded.
function oversizedFileError(entries: Iterable<ContentEntry>, settings: ReleaseSettings): PublishError | null {
  for (const entry of entries) {
    for (const [source, file] of splitFiles(entry).own) {
      const kind = fileKindById(file.kind);
      if (kind === null || kind.variants) continue;
      const limit = limitOf(kind, settings);
      if (file.bytes <= limit.maxBytes) continue;
      const over = `${JSON.stringify(source)} is ${sizeText(file.bytes)}, over this site's ${kind.id} limit`;
      return new PublishError(
        'PUBLISH_DATA_LIMIT',
        `${over} of ${sizeText(limit.maxBytes)}. ${fileFix(kind, settings)}`,
      );
    }
  }
  return null;
}

/** Throws PublishError('PUBLISH_DATA_LIMIT') when a data file or the release's data files exceed the site's limits. */
export function refuseOversizedData(entries: Iterable<ContentEntry>, settings: ReleaseSettings): void {
  const listed = [...entries];
  const oversized = oversizedFileError(listed, settings);
  if (oversized) throw oversized;
  const total = releaseDataBytes(listed);
  if (total > settings.maxReleaseBytes) throw dataLimitError(total, settings);
}

/** The release a publish would make before its uploads: live, with each prepared page's entry in place. */
export function composedWithLive(live: Pick<ContentReleaseRecord, 'entries'>, prepared: readonly PreparedEntry[]) {
  const byPage = new Map(Object.values(live.entries).map((entry) => [entry.page_id, entry]));
  for (const { entry } of prepared) byPage.set(entry.page_id, entry);
  return byPage.values();
}

// What a site without `files` holds its release entries to: the installation's ceilings. Its entries list data
// files only when they were made while the site had the setting (a reviewed preview, a page not published again).
function ceilingSettings(ceilings: FileCeilings): ReleaseSettings {
  const limits = Object.fromEntries(
    DATA_KINDS.map((kind) => [kind.id, kindLimitOf(kind, ceilingOf(kind, ceilings), ceilings)]),
  );
  return { maxReleaseBytes: ceilings.maxReleaseBytes, releaseCeilingBytes: ceilings.maxReleaseBytes, limits };
}

/** The videos of the pages' own folders: the one kind of data files that is held to what delivers the site. */
const ownVideosOf = (entries: readonly ContentEntry[]): LinkedFile[] =>
  entries.flatMap((entry) => {
    const videos = splitFiles(entry).own.filter(([, { kind }]) => kind === 'video');
    return videos.map(([name, { sha256, ext, bytes }]) => ({ name, sha256, ext, bytes, pages: [entry.page_id] }));
  });

/**
 * The publisher step: checks the limits of the site's data setting; on a site without one, the data files its
 * entries still list against the installation's ceilings (nothing to check when they list none). On every site: that
 * its linked files of the media catalog, and its videos, can be delivered.
 */
export function dataLimit(
  settings: DataSettings | null,
  ceilings: FileCeilings = DEFAULT_FILE_CEILINGS,
  delivery: DeliveryCeiling | null = null,
) {
  const effective = settings ?? ceilingSettings(ceilings);
  function checkDataLimit(entries: Iterable<ContentEntry>): void {
    const listed = [...entries];
    refuseOversizedData(listed, effective);
    refuseUndeliverable([...linkedFilesOf(listed), ...ownVideosOf(listed)], delivery);
  }
  return { checkDataLimit };
}
