// Whether the store has the files of the media catalog that a release lists (docs/contracts/media-catalog.md §7.4).
// A release that links one its readers cannot get is not made, whoever prepared the page: this preview, an earlier one
// whose entry is kept, or live. The store is asked for each file at its size, once in an operation, however many of its
// pages link it.
//
// Such a file may be as large as the catalog takes, so nothing here holds one whole: a store that cannot tell its size,
// or cannot stream it where its bytes are compared, is refused.
import { checkStoredStream } from '@foliwake/versioned-repository/store';

import { OriginalUnavailable, objectKeyOf, requireOriginal } from '../catalog/index.js';
import type { AssetVersion } from '../content/page-assets.js';
import { onceEach } from '../shared/once-each.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { splitFiles } from './catalog-files.js';
import { listPages } from './code-change-warnings.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { dataKey } from './data-keys.js';
import type { ContentEntry } from './records.js';
import type { boundedUploads } from './receipts.js';

type LinkedVersion = Pick<AssetVersion, 'sha256' | 'ext' | 'class' | 'bytes'>;

/** A file of the catalog that entries list, and the pages that link it. */
interface LinkedFile {
  version: LinkedVersion;
  pages: string[];
}

/** The linked files of the entries, once for each key. */
function linkedFiles(entries: Iterable<ContentEntry>): Map<string, LinkedFile> {
  const files = new Map<string, LinkedFile>();
  for (const entry of entries) {
    for (const [, { sha256, ext, bytes }] of splitFiles(entry).catalog) {
      const key = dataKey(sha256, ext);
      const file = files.get(key) ?? { version: { sha256, ext, bytes, class: 'media' }, pages: [] };
      file.pages.push(entry.page_id);
      files.set(key, file);
    }
  }
  return files;
}

/** The keys of the entries that are files of the catalog. */
export const catalogKeysOf = (entries: Iterable<ContentEntry>): ReadonlySet<string> =>
  new Set(linkedFiles(entries).keys());

function unavailable({ pages }: LinkedFile, key: string, why: OriginalUnavailable): PublishError {
  return new PublishError(
    'PUBLISH_BINDING_UNAVAILABLE',
    `The file ${key} of the media catalog cannot be linked: ${why.message}. These pages of the release link it: ` +
      `${listPages(pages).named}. Upload the file again and preview these pages, or take the links out of them. ` +
      'Nothing was changed.',
  );
}

/** A store that did not answer is a failure of the store, so an unknown commit stays unknown and is tried again. */
function failureOf(file: LinkedFile, key: string, error: unknown): unknown {
  if (!(error instanceof OriginalUnavailable)) return error;
  if (error.why === 'unread') return new StoreError('unavailable', `The linked file ${key}: ${error.message}`);
  return unavailable(file, key, error);
}

type ObjectStore = Pick<Store, 'get'> & Partial<Pick<Store, 'head'>>;

export function catalogFileChecks(
  store: ObjectStore,
  { forEachBounded }: Pick<ReturnType<typeof boundedUploads>, 'forEachBounded'>,
) {
  const answers = new WeakMap<PublishIntent, ReturnType<typeof onceEach<void>>>();

  /** Refuses (OriginalUnavailable) a linked file that the store does not have at its size; asked once an operation. */
  function askForFile(intent: PublishIntent, version: LinkedVersion): Promise<void> {
    const once = answers.get(intent) ?? onceEach<void>();
    answers.set(intent, once);
    return once(objectKeyOf(version), () => requireOriginal(store, version));
  }

  /** Refuses a release of these entries when the store does not have every file of the catalog that they link. */
  async function requireCatalogFiles(intent: PublishIntent, entries: Iterable<ContentEntry>): Promise<void> {
    await forEachBounded([...linkedFiles(entries)], async ([key, file]) => {
      try {
        await askForFile(intent, file.version);
      } catch (error) {
        throw failureOf(file, key, error);
      }
    });
  }

  return { askForFile, requireCatalogFiles };
}

/**
 * Compares the bytes of a file of the catalog with its address as they stream. A store that cannot stream is refused,
 * and none is asked by an ETag: where that does not match, the answer is the whole object.
 */
export async function checkCatalogStream(store: Pick<Store, 'get' | 'getStream'>, key: string, digest: string) {
  if (typeof store.getStream === 'function') return checkStoredStream(store, key, digest, null);
  throw new PublishError(
    'PUBLISH_BINDING_UNAVAILABLE',
    `The file ${key} of the media catalog cannot be checked: the storage of this site cannot send a file in pieces, ` +
      'and such a file is never read whole. Nothing was changed.',
  );
}
