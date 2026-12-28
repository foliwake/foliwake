// The files of a page on live against those in the preview: the data files of its source, by name; and the stored
// files its pictures are made of, which have no names, so that only the lists can be compared.
import { isAssetReference } from '../../content/page-assets.js';
import { dataKey } from '../../publish/data-keys.js';
import { asLiveEntry } from '../../publish/preview-entries.js';
import type { ContentEntry } from '../../publish/records.js';
import { type ReleaseDataFile, entryDataFiles } from '../../publish/release-data-files.js';
import type { EntryPair } from './item-uses.js';

export interface FileFacts {
  sha256: string;
  bytes: number;
}

export interface FileChange {
  /** Its path in the source. */
  name: string;
  /** The data file it was prepared for; null: a data file itself. */
  companionOf: string | null;
  change: 'added' | 'removed' | 'changed';
  live: FileFacts | null;
  preview: FileFacts | null;
}

/** A file of the media catalog is listed under its reference, and told as an item (./item-uses.ts). */
const isOfSource = ({ name, companionOf }: ReleaseDataFile): boolean => !isAssetReference(companionOf ?? name);

const keyOf = ({ name, companionOf }: ReleaseDataFile): string => JSON.stringify([companionOf ?? name, name]);

const filesOf = (entry: ContentEntry): Map<string, ReleaseDataFile> =>
  new Map(
    entryDataFiles(entry)
      .filter(isOfSource)
      .map((file) => [keyOf(file), file]),
  );

const factsOf = (file: ReleaseDataFile | undefined): FileFacts | null =>
  file === undefined ? null : { sha256: file.sha256, bytes: file.bytes };

function changeOf(
  live: ReleaseDataFile | undefined,
  preview: ReleaseDataFile | undefined,
): FileChange['change'] | null {
  if (live === undefined) return 'added';
  if (preview === undefined) return 'removed';
  return live.sha256 === preview.sha256 && live.ext === preview.ext ? null : 'changed';
}

/** The data files of the source that the page has on one side only, or with other bytes. */
export function compareFiles({ live, preview }: EntryPair): FileChange[] {
  const [before, now] = [filesOf(live), filesOf(preview)];
  const changes: FileChange[] = [];
  for (const key of [...new Set([...before.keys(), ...now.keys()])].sort()) {
    const [was, is] = [before.get(key), now.get(key)];
    const change = changeOf(was, is);
    if (change === null) continue;
    const { name, companionOf } = (is ?? was)!;
    changes.push({ name, companionOf, change, live: factsOf(was), preview: factsOf(is) });
  }
  return changes;
}

/**
 * The lists of stored picture files, without the data files. `fewer`: live lists files the preview does not, and the
 * preview lists none that live does not; `differ`: any other difference.
 */
export type PictureFiles = 'same' | 'fewer' | 'differ';

function pictureKeys(entry: ContentEntry): Set<string> {
  const data = new Set(entryDataFiles(entry).map(({ sha256, ext }) => dataKey(sha256, ext)));
  return new Set(asLiveEntry(entry).media.filter((key) => !data.has(key)));
}

export function comparePictureFiles({ live, preview }: EntryPair): PictureFiles {
  const [before, now] = [pictureKeys(live), pictureKeys(preview)];
  const isWithin = [...now].every((key) => before.has(key));
  if (!isWithin) return 'differ';
  return before.size === now.size ? 'same' : 'fewer';
}
