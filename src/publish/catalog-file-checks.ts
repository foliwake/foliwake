// Whether the files of the media catalog that a release links can be had (docs/contracts/media-catalog.md §7.2, §7.4).
// A release that links one its readers cannot get is not made, whoever prepared the page: this preview, an earlier one
// whose entry is kept, or live. The store is asked for each file at its size, once in an attempt to write the release,
// however many of its pages link it. Another attempt asks again: a file may have gone meanwhile.
//
// The files are kept with the operation, so that they are checked again, with no record read, where its release is not
// composed again: when recovery sends the reference write once more, maybe in another process under other settings, and
// when a full preview only gets a new parent. An unpublish, a rollback and a code release compose no pages and keep
// none, so they are never held up.
//
// Such a file may be as large as the catalog takes, so nothing here holds one whole: a store that cannot tell its size,
// or cannot stream it where its bytes are compared, is refused.
import { checkStoredStream } from '@foliwake/versioned-repository/store';

import { OriginalUnavailable, objectKeyOf, requireOriginal } from '../catalog/index.js';
import type { AssetVersion } from '../content/page-assets.js';
import { onceEach } from '../shared/once-each.js';
import type { DeliveryCeiling } from '../sites/delivery-ceiling.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { type LinkedFile, linkedFilesOf } from './catalog-files.js';
import { listPages } from './code-change-warnings.js';
import { dataKey } from './data-keys.js';
import type { PublishIntent } from './db.js';
import { refuseUndeliverable } from './delivery-ceiling.js';
import { PublishError } from './errors.js';
import type { boundedUploads } from './receipts.js';
import type { ContentEntry } from './records.js';

type LinkedVersion = Pick<AssetVersion, 'sha256' | 'ext' | 'class' | 'bytes'>;

const keyOf = ({ sha256, ext }: LinkedFile): string => dataKey(sha256, ext);

function unavailable(file: LinkedFile, why: OriginalUnavailable): PublishError {
  return new PublishError(
    'PUBLISH_BINDING_UNAVAILABLE',
    `The file ${keyOf(file)} of the media catalog cannot be linked: ${why.message}. These pages of the release link ` +
      `it: ${listPages(file.pages).named}. Upload the file again and preview these pages, or take the links out of ` +
      'them. Nothing was changed.',
  );
}

/** A store that did not answer is a failure of the store, so an unknown commit stays unknown and is tried again. */
function failureOf(file: LinkedFile, error: unknown): unknown {
  if (!(error instanceof OriginalUnavailable)) return error;
  if (error.why === 'unread') return new StoreError('unavailable', `The linked file ${keyOf(file)}: ${error.message}`);
  return unavailable(file, error);
}

/** The files whose pages `recheckReviewed` (expected-version.ts) does not ask for, right before the same write. */
function notAskedYet({ kind, pages }: PublishIntent, files: readonly LinkedFile[]): readonly LinkedFile[] {
  if (kind === 'preview') return files;
  const asked = new Set(pages);
  return files.filter((file) => !file.pages.some((page) => asked.has(page)));
}

/** Keeps with the operation which files of the catalog its release links; none leaves it as it was. */
export function keepLinkedFiles(intent: PublishIntent, entries: Iterable<ContentEntry>): LinkedFile[] {
  const files = linkedFilesOf(entries);
  delete intent.linked_files;
  if (files.length > 0) intent.linked_files = files;
  return files;
}

type ObjectStore = Pick<Store, 'get'> & Partial<Pick<Store, 'head'>>;

export interface CatalogFileOptions extends Pick<ReturnType<typeof boundedUploads>, 'forEachBounded'> {
  /** The largest file that can be delivered now; null: any. */
  delivery: DeliveryCeiling | null;
}

export function catalogFileChecks(store: ObjectStore, { forEachBounded, delivery }: CatalogFileOptions) {
  const answers = new WeakMap<PublishIntent, ReturnType<typeof onceEach<void>>>();

  /** Refuses (OriginalUnavailable) a linked file that the store does not have at its size; asked once an attempt. */
  function askForFile(intent: PublishIntent, version: LinkedVersion): Promise<void> {
    const once = answers.get(intent) ?? onceEach<void>();
    answers.set(intent, once);
    return once(objectKeyOf(version), () => requireOriginal(store, version));
  }

  async function requireFile(intent: PublishIntent, file: LinkedFile): Promise<void> {
    const { sha256, ext, bytes } = file;
    try {
      await askForFile(intent, { sha256, ext, bytes, class: 'media' });
    } catch (error) {
      throw failureOf(file, error);
    }
  }

  /** The last question of an attempt: what it was told holds for no later one. */
  async function requireFiles(intent: PublishIntent, files: readonly LinkedFile[]): Promise<void> {
    try {
      await forEachBounded(files, (file) => requireFile(intent, file));
    } finally {
      answers.delete(intent);
    }
  }

  /** Refuses a composed release when the store does not have every file of the catalog that it links. */
  const requireCatalogFiles = (intent: PublishIntent, entries: Iterable<ContentEntry>): Promise<void> =>
    requireFiles(intent, keepLinkedFiles(intent, entries));

  /** The files of a release that was composed before, checked by what holds now. */
  async function recheckLinkedFiles(intent: PublishIntent): Promise<void> {
    const files = intent.linked_files ?? [];
    refuseUndeliverable(files, delivery);
    await requireFiles(intent, notAskedYet(intent, files));
  }

  return { askForFile, requireCatalogFiles, recheckLinkedFiles };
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
