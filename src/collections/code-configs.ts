// The collections a sync job captures at acceptance (docs/contracts/structured-content.md §5.5): those of the live
// code release, and of the code waiting in preview when the preview holds new code. Read from the site's store; a
// damaged release is reported, never replaced by a guess.
import type { CollectionSite } from '@foliwake/tabular-core';

import { readListedCodeFile } from '../publish/code-artifact.js';
import { isPendingCode } from '../publish/pending-code.js';
import {
  type CodeReleaseId,
  codeReleaseKey,
  LIVE_KEY,
  optionalPropertyOf,
  PREVIEW_KEY,
  siteReleaseKey,
  trustRecord,
} from '../publish/records.js';
import type { Store } from '../store/types.js';
import type { CollectionConfigs } from './requests.js';
import { collectionSiteOf, releaseCollectionFiles } from './site-code.js';

async function json(store: Pick<Store, 'get'>, key: string): Promise<unknown> {
  const object = await store.get(key);
  return object.status === 'ok' ? (JSON.parse(object.body.toString('utf8')) as unknown) : null;
}

/** The site release a reference names, or null when there is no reference yet. */
async function siteReleaseOf(store: Pick<Store, 'get'>, refKey: string) {
  const ref = await json(store, refKey);
  if (ref === null) return null;
  // The preview reference has the shape of the live one (refs/preview.json, releases-delivery.md §2).
  const name = trustRecord('site-ref', ref).site_release;
  return trustRecord('site-release', await json(store, siteReleaseKey(name)));
}

/** The models and collections of a stored code release, checked as `code prepare` checked them. */
export async function readCodeCollections(
  store: Pick<Store, 'get'>,
  id: CodeReleaseId,
): Promise<CollectionSite | null> {
  const record = await json(store, codeReleaseKey(id));
  const files = optionalPropertyOf(record, 'files');
  const listed = files !== null && typeof files === 'object' ? Object.keys(files) : [];
  const read = async (file: string) => (await readListedCodeFile(store, id, file, record)) ?? new Uint8Array();
  return collectionSiteOf(await releaseCollectionFiles(listed, read));
}

async function waitingCode(store: Pick<Store, 'get'>, liveCode: CodeReleaseId): Promise<CodeReleaseId | null> {
  const preview = await siteReleaseOf(store, PREVIEW_KEY);
  return preview !== null && isPendingCode(preview, liveCode) ? preview.code_release : null;
}

/** The collections of the live code and of the code waiting in preview. */
export async function readCollectionConfigs(store: Pick<Store, 'get'>): Promise<CollectionConfigs> {
  const live = await siteReleaseOf(store, LIVE_KEY);
  if (live === null) return { live: null, waiting: null };
  const configs: CollectionConfigs = { live: await readCodeCollections(store, live.code_release), waiting: null };
  const waiting = await waitingCode(store, live.code_release);
  if (waiting === null) return configs;
  try {
    return { ...configs, waiting: await readCodeCollections(store, waiting) };
  } catch (error) {
    const problem = `the collections of code release ${waiting} cannot be read: ${(error as Error).message}`;
    return { ...configs, problems: [problem] };
  }
}
