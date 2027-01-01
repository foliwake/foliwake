// Collections read from documents, before anything of a code release goes to preview or live: their documents must be
// private in the content it is built with. Refused are a site without the setting `collections` and a declared folder
// that the content does not hold (structured-content.md §5.7).
import type { CollectionSite } from '@foliwake/tabular-core';

import { readCodeCollections } from '../collections/code-configs.js';
import { documentCollections, documentsOffProblem } from '../collections/document-roots.js';
import type { CollectionReading } from '../collections/reading.js';
import { collectionSiteOf } from '../collections/site-code.js';
import { CollectionProblem, type PinnedSnapshots } from '../collections/table-source.js';
import type { CodeArtifact } from './code-artifact.js';
import { collectionFilesOf } from './code-config-checks.js';
import { PublishError } from './errors.js';
import type { PublisherCore } from './publisher-core.js';
import { type CodeReleaseId, codeReleaseKey, optionalPropertyOf } from './records.js';

type Reading = Pick<CollectionReading, 'tables'> | null | undefined;

/** Whether the record of a code release says that its collections read documents, so that others read nothing more. */
export async function readsDocuments(readRecord: PublisherCore['readStoredRecord'], code: CodeReleaseId) {
  return optionalPropertyOf(await readRecord(codeReleaseKey(code)), 'collection_documents') === true;
}

/** Refuses code whose collections read documents on a site without the setting `collections`. */
function refuseDocumentsOff(site: CollectionSite | null, reading: Reading): void {
  const problem = documentsOffProblem(site, !!reading);
  if (problem !== null) throw new PublishError('COLLECTION_DOCUMENTS_OFF', `${problem}. Nothing was changed.`);
}

/** The same, and refuses documents that are not where the code declares them, in the content of `pinned`. */
export async function refuseOpenDocuments(
  site: CollectionSite | null,
  reading: Reading,
  pinned: PinnedSnapshots | null,
): Promise<void> {
  refuseDocumentsOff(site, reading);
  const collections = documentCollections(site);
  if (!reading || collections.length === 0) return;
  const tables = reading.tables(pinned);
  for (const collection of collections) {
    await tables.requireDocuments(collection).catch((error: unknown) => {
      if (!(error instanceof CollectionProblem)) throw error;
      const why = `the documents of collection "${collection.name}" cannot be kept private: ${error.message}`;
      throw new PublishError('COLLECTION_DOCUMENTS_MISSING', `${why}. Nothing was changed.`);
    });
  }
}

/** The checks of code operations, which pin no content: `reading` is the site's, null without the setting. */
export function documentRules({ store }: Pick<PublisherCore, 'store'>, reading: Reading) {
  /** Captured code, before it is uploaded. Its documents may not be synced yet, so they are not asked for. */
  function refuseCapturedDocuments(files: ReadonlyMap<string, Buffer>): void {
    refuseDocumentsOff(collectionSiteOf(collectionFilesOf(files)), reading);
  }

  /** Code that goes live with the pages live has; one that reads no documents costs no request. */
  async function refuseReleasedDocuments({ id, record }: Pick<CodeArtifact, 'id' | 'record'>): Promise<void> {
    if (record.collection_documents !== true) return;
    const site = await readCodeCollections(store, id, async () => record);
    await refuseOpenDocuments(site, reading, null);
  }

  return { refuseCapturedDocuments, refuseReleasedDocuments };
}
