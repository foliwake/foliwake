// How one page differs between live and the preview, told from the two stored entries and the uses records alone. What
// these cannot tell is said to be not known: no part of the answer claims that nothing else changed when it cannot see.
import { samePageInputs } from '../../bindings/review.js';
import { PICTURE_KIND } from '../../catalog/index.js';
import { asLiveEntry } from '../../publish/preview-entries.js';
import { type ContentEntry, entryDigest } from '../../publish/records.js';
import { type FilesCompared, type PictureFiles, compareFiles, comparePictureFiles, pictureFilesFell } from './files.js';
import type { UsesRecords } from './item-binding.js';
import { type EntryPair, type ItemChange, type ItemsCompared, compareItems } from './item-uses.js';

export interface PageDifference {
  /** Made from the same source and the same versions of data and items; false: not the same, or not recorded. */
  sameInputs: boolean;
  items: ItemsCompared;
  files: FilesCompared;
  /**
   * The stored files of its pictures; `not-known`: the lists differ, and a picture of the catalog may be why, or the
   * binding is not whole.
   */
  pictureFiles: PictureFiles;
  /**
   * A difference besides those: `none`: the stored entries are equal; `differs`: there is one, such as its text;
   * `not-known`: the entries differ, and what is told above may be all of it or not.
   */
  other: 'none' | 'differs' | 'not-known';
}

/** What a reader of a page may lose with this preview, or what could not be compared. */
export type PageWarning = 'PAGE_LOST_PICTURES' | 'PAGE_LOST_FILES' | 'PAGE_FEWER_PICTURE_FILES' | 'PAGE_NOT_COMPARED';

const isPicture = ({ kind }: ItemChange): boolean => kind === PICTURE_KIND;

const isLoss = ({ change }: ItemChange): boolean => change === 'removed' || change === 'fewer';

function pictureFilesOf(pair: EntryPair, items: ItemsCompared): PageDifference['pictureFiles'] {
  if (items.state === 'binding-unreadable') return 'not-known'; // a stored copy may belong to a linked file or a picture
  const files = comparePictureFiles(pair);
  if (files === 'same' || files === 'not-known') return files;
  return items.state === 'compared' && !items.changes.some(isPicture) ? files : 'not-known';
}

/** The entries as they are, without the HTML contract, which belongs to the whole release. */
const isSameEntry = ({ live, preview }: EntryPair): boolean =>
  entryDigest(live, 0) === entryDigest(asLiveEntry(preview), 0);

/** Values that no item and no file can change. */
const ownValues = ({ metadata }: ContentEntry): string =>
  JSON.stringify([metadata.title, metadata.description, metadata.lang, metadata.fields]);

function otherOf(pair: EntryPair, { items, files, pictureFiles }: Omit<PageDifference, 'other'>) {
  if (isSameEntry(pair)) return 'none';
  if (ownValues(pair.live) !== ownValues(pair.preview)) return 'differs';
  const isWhole = items.state === 'compared' && files.state === 'compared';
  const isUnexplained = isWhole && items.changes.length === 0 && files.changes.length === 0 && pictureFiles === 'same';
  return isUnexplained ? 'differs' : 'not-known';
}

export function pageDifference(pair: EntryPair, records: UsesRecords): PageDifference {
  const items = compareItems(pair, records);
  const told = {
    sameInputs: samePageInputs(pair.live, pair.preview),
    items,
    files: compareFiles(pair),
    pictureFiles: pictureFilesOf(pair, items),
  };
  return { ...told, other: otherOf(pair, told) };
}

export function pageWarnings(pair: EntryPair, { items, files }: PageDifference): PageWarning[] {
  const lost = items.changes.filter(isLoss);
  const warnings: PageWarning[] = [];
  if (lost.some(isPicture)) warnings.push('PAGE_LOST_PICTURES');
  if (lost.some((item) => !isPicture(item)) || files.changes.some(({ change }) => change === 'removed'))
    warnings.push('PAGE_LOST_FILES');
  // Also beside a changed picture of the catalog: its files have no names here, so they cannot excuse the fall. With
  // a binding that is not whole, a stored copy of a linked file cannot be told from a picture.
  if (items.state !== 'binding-unreadable' && pictureFilesFell(pair)) warnings.push('PAGE_FEWER_PICTURE_FILES');
  if (items.state !== 'compared' || files.state !== 'compared') warnings.push('PAGE_NOT_COMPARED');
  return warnings;
}
