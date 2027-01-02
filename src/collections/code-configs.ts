// The collections a sync job captures at acceptance (docs/contracts/structured-content.md §5.5): those of the live
// code release, of the code waiting in preview when the preview holds new code, and of the prepared code a migration
// sync names (`sync --code`). Read from the site's store; a damaged release is reported, never replaced by a guess.
import { readCodeSiteConfig, readListedCodeFile } from '../publish/code-artifact.js';
import { isPendingCode } from '../publish/pending-code.js';
import {
  type CodeReleaseId,
  codeReleaseId,
  codeReleaseKey,
  LIVE_KEY,
  optionalPropertyOf,
  PREVIEW_KEY,
  PREVIEW_PREFIX,
  siteReleaseKey,
  trustRecord,
} from '../publish/records.js';
import type { Store } from '../store/types.js';
import type { CollectionConfigs } from './requests.js';
import { type CodeCollections, collectionSiteOf, releaseCollectionFiles } from './site-code.js';

async function json(store: Pick<Store, 'get'>, key: string): Promise<unknown> {
  const object = await store.get(key);
  return object.status === 'ok' ? (JSON.parse(object.body.toString('utf8')) as unknown) : null;
}

/** The name of the site release a reference names, or null when there is no reference yet. */
async function siteReleaseName(store: Pick<Store, 'get'>, refKey: string) {
  const ref = await json(store, refKey);
  // The preview reference has the shape of the live one (refs/preview.json, releases-delivery.md §2).
  return ref === null ? null : trustRecord('site-ref', ref).site_release;
}

/** The live site release, or null when there is no live release yet. */
async function liveSiteRelease(store: Pick<Store, 'get'>) {
  const name = await siteReleaseName(store, LIVE_KEY);
  if (name === null) return null;
  return trustRecord('site-release', await json(store, siteReleaseKey(name)));
}

/** The preview site release, kept under the preview prefix; a reference to a missing record throws. */
async function previewSiteRelease(store: Pick<Store, 'get'>) {
  const name = await siteReleaseName(store, PREVIEW_KEY);
  if (name === null) return null;
  const record = await json(store, siteReleaseKey(name, PREVIEW_PREFIX));
  if (record === null) throw new Error(`the preview names site release ${name}, which has no record in the store`);
  return trustRecord('site-release', record);
}

/** Thrown when a code release's record cannot be trusted: no table is read under a code nobody can verify. */
export class CollectionCodeUnreadable extends Error {}

/** The listed files of a code release record: present, of its schema, hashing to its ID, with a file map. */
function listedFilesOf(record: unknown, id: CodeReleaseId): string[] {
  const unreadable = (why: string) => new CollectionCodeUnreadable(`code release ${id} ${why}`);
  if (record === null) throw unreadable('has no record in the store');
  if (optionalPropertyOf(record, 'schema') !== 'code-release/1') throw unreadable('has a record of another schema');
  if (codeReleaseId(record) !== id) throw unreadable('has a record that does not hash to its ID');
  const files = optionalPropertyOf(record, 'files');
  if (files === null || typeof files !== 'object' || Array.isArray(files)) throw unreadable('lists no files');
  return Object.keys(files);
}

/** The models and collections of a stored code release, checked as `code prepare` checked them. */
export async function readCodeCollections(
  store: Pick<Store, 'get'>,
  id: CodeReleaseId,
  readRecord: (key: string) => Promise<unknown> = (key) => json(store, key),
): Promise<CodeCollections | null> {
  const record = await readRecord(codeReleaseKey(id));
  const listed = listedFilesOf(record, id);
  const read = async (file: string) => {
    const bytes = await readListedCodeFile(store, id, file, record);
    if (bytes === null) throw new CollectionCodeUnreadable(`code release ${id}: ${file} cannot be read`);
    return bytes;
  };
  const site = collectionSiteOf(await releaseCollectionFiles(listed, read));
  if (site === null) return null;
  const { readers = null } = await readCodeSiteConfig(store, id, record);
  return { ...site, readers };
}

/** The code waiting in preview, or null when the preview holds no new code. */
export async function waitingCode(store: Pick<Store, 'get'>, liveCode: CodeReleaseId): Promise<CodeReleaseId | null> {
  const preview = await previewSiteRelease(store);
  return preview === null || !isPendingCode(preview, liveCode) ? null : preview.code_release;
}

/** The waiting code (when found) and its collections; whatever fails is a problem, never a stop. */
async function withWaiting(store: Pick<Store, 'get'>, liveCode: CodeReleaseId) {
  let code: CodeReleaseId | null = null;
  try {
    code = await waitingCode(store, liveCode);
    return { code, waiting: code === null ? null : await readCodeCollections(store, code) };
  } catch (error) {
    const problem = `the collections of the code waiting in preview cannot be read: ${(error as Error).message}`;
    return { code, waiting: null, problems: [problem] };
  }
}

/** The prepared code's collections when it is new code; whatever fails is a problem, never a stop. */
async function withPrepared(store: Pick<Store, 'get'>, prepared: CodeReleaseId, known: (CodeReleaseId | null)[]) {
  if (known.includes(prepared)) return {};
  try {
    return { prepared: await readCodeCollections(store, prepared) };
  } catch (error) {
    return { preparedProblems: [`its collections cannot be read: ${(error as Error).message}`] };
  }
}

/**
 * The collections of the live code, of the code waiting in preview and, for a migration sync, of its prepared code.
 * A live code that cannot be read throws: the sync then fails, and never selects a snapshot without the tables live
 * code needs. Anything about the waiting or the prepared code (finding the preview, a record, its files) is reported
 * and never stops the sync. Prepared code that is live or waiting already is read once, in that role.
 */
export async function readCollectionConfigs(
  store: Pick<Store, 'get'>,
  prepared: CodeReleaseId | null = null,
): Promise<CollectionConfigs> {
  const live = await liveSiteRelease(store);
  if (live === null) return { live: null, waiting: null };
  const configs: CollectionConfigs = { live: await readCodeCollections(store, live.code_release), waiting: null };
  const { code, ...waiting } = await withWaiting(store, live.code_release);
  if (prepared === null) return { ...configs, ...waiting };
  return { ...configs, ...waiting, ...(await withPrepared(store, prepared, [live.code_release, code])) };
}
