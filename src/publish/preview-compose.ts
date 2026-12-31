// Composing a preview (releases contract §3.4, preview-preserve amendment), moved from index.ts: the
// shape of a composition, the live bodies copied under preview/ (media keys are shared, never copied),
// and the checks of what a preview keeps without compiling it. composePreview is in preview-composition.ts.
import { checkStoredBytes, knownContentEtag } from '@foliwake/versioned-repository/store';

import { checkCatalogStream } from './catalog-file-checks.js';
import { catalogKeysOf } from './catalog-files.js';
import type { PublishIntent, RetainedEntry } from './db.js';
import type { IntentFacts } from './intent-facts.js';
import { entryDialectChanged } from './dialects.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type ContentEntry,
  type SiteReleaseId,
  PREVIEW_PREFIX,
  contentReleaseKey,
  entryObjectKeys,
  isSharedMediaKey,
  markdownKey,
  siteReleaseKey,
} from './records.js';
import type { PublisherSteps } from './step-types.js';
import type { reviewedPreviews } from './expected-version.js';
import { type UploadSession, referencedObjects, uniqueByKey } from './upload-session.js';
import * as timings from '../observability/timings.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';
import { checkStoredFile, getWhole } from '../store/whole-reads.js';

export interface PreviewComposition {
  entries: Record<string, ContentEntry>;
  /** Live entries the preview shows: their bodies are copied into preview/; their media keys are shared. */
  fromLive: ContentEntry[];
  /** Entries kept from the base preview: their preview/ objects are verified, never rewritten. */
  kept: Array<{ path: string; entry: ContentEntry }>;
  /**
   * Copies of live that inherit the base preview's Markdown (preview Markdown URLs):
   * only that preview/ Markdown object is verified, never copied or rewritten.
   */
  inherited: Array<{ path: string; entry: ContentEntry }>;
}

export const reconcile = (message: string): PublishError =>
  new PublishError('PUBLISH_PREVIEW_RECONCILE', `${message} The preview is unchanged.`);

// Where a kept entry was prepared: the base preview's own operation when it
// prepared the page, else what that operation recorded for its kept entry;
// null when this state database does not know (never guessed).
export function preparedByOf(
  baseIntent: IntentFacts | null,
  baseId: SiteReleaseId,
): (pageId: string) => RetainedEntry['prepared_by'] {
  if (!baseIntent) return () => null;
  const { operation_id: operation, pages, retained = [] } = baseIntent;
  const prepared = new Set(pages);
  const earlier = new Map(retained.map((kept) => [kept.page_id, kept.prepared_by]));
  return (pageId) => (prepared.has(pageId) ? { operation, site_release: baseId } : (earlier.get(pageId) ?? null));
}

// Entries this preview keeps without compiling them must have the dialect this code gives their
// pages: a default change can produce identical HTML, so the body says nothing.
export function refuseKeptDialects(
  intent: PublishIntent,
  live: LiveState,
  selectedIds: ReadonlySet<string>,
  kept: readonly { entry: ContentEntry }[],
): void {
  const basis = intent.dialect_basis;
  if (!basis) return;
  const keptIds = new Set(kept.map((k) => k.entry.page_id));
  const fromLive = Object.values(live.cr.entries).filter(
    (entry) => !selectedIds.has(entry.page_id) && !keptIds.has(entry.page_id),
  );
  const changed = [...kept.map((k) => k.entry), ...fromLive].filter((entry) => entryDialectChanged(entry, basis));
  if (changed.length === 0) return;
  const names = changed
    .map((entry) => `"${entry.page_id}"`)
    .sort()
    .join(', ');
  throw reconcile(
    `Page(s) ${names} were compiled with another dialect than this code and content give them, or nothing shows which one (site default: ${basis.site_default ?? 'none'}), so they cannot be kept. Include them in the update or run a full preview; a page with errors must be fixed first, and a page with no source can only be unpublished.`,
  );
}

/** A shared media key and its content address; `isOfCatalog`: a file of the media catalog, never read whole. */
interface SharedMedia {
  key: string;
  digest: string;
  isOfCatalog: boolean;
}

/** Compares a shared object with its address. A data file is hashed as it streams. */
function checkSharedMedia(store: Store, { key, digest, isOfCatalog }: SharedMedia, etag: Etag) {
  return isOfCatalog ? checkCatalogStream(store, key, digest) : checkStoredFile(store, key, digest, etag);
}

type Etag = ReturnType<typeof knownContentEtag>;

/** Live objects copied under preview/, and the objects the base preview references. */
export function previewCopies(
  { store, readRecord }: PublisherCore,
  { verifyExisting }: Pick<PublisherSteps, 'verifyExisting'>,
) {
  // Copies one live object create-only to its preview/ key (same bytes). A copy the base
  // preview references whose stored bytes have the object's SHA-256 (its content address,
  // `digest`) is verified in place; the live object is then not read and nothing is written.
  // A content-addressed copy a trusted base names (`trusted`, see trustedBaseObjects) is not read at all.
  async function copyToPreview(
    { key, digest }: { key: string; digest: string | null },
    session: UploadSession,
    trusted: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const target = `${PREVIEW_PREFIX}${key}`;
    if (digest !== null && trustObject(target, digest, session, trusted)) return;
    if (digest !== null && (await session.verifyExisting(target, digest))) return;
    const object = await store.get(key);
    if (object.status !== 'ok') throw new StoreError('integrity', `Live object ${key} is missing from the store`);
    await session.put(target, object.body, object.contentType ?? 'application/octet-stream');
  }

  // A shared media key a copy of live lists is not copied (contract §2), but it must be in the store, as
  // the copy of it had to be: a key a trusted base names is not asked for (trustedBaseObjects), any other is
  // asked with `head` where the store has it, else read. verifyExisting: read and its SHA-256 compared.
  // A file of the catalog was asked for with the whole composition (requireCatalogFiles).
  async function requireLiveMedia(
    { key, digest, isOfCatalog = false }: { key: string; digest: string | null; isOfCatalog?: boolean },
    session: UploadSession,
    trusted: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    if (isOfCatalog && !verifyExisting) return;
    if (digest !== null && trustObject(key, digest, session, trusted)) return;
    if (digest !== null && session.verified(key, digest)) return;
    timings.count('preview.live-media.checked');
    if (verifyExisting && digest !== null) return readLiveMedia({ key, digest, isOfCatalog }, session);
    const found = store.head ? await store.head(key) : await getWhole(store, key);
    if (found.status !== 'ok') throw new StoreError('integrity', `Live object ${key} is missing from the store`);
  }

  // verifyExisting: a live media object a copy of live lists, read and its SHA-256 compared (no ETag).
  async function readLiveMedia(object: SharedMedia, session: UploadSession): Promise<void> {
    const { key, digest } = object;
    const found = await checkSharedMedia(store, object, null);
    if (found.status === 'missing') throw new StoreError('integrity', `Live object ${key} is missing from the store`);
    if (found.status === 'different') {
      throw new StoreError('integrity', `Live object ${key} is not the bytes its address names`);
    }
    session.markVerified(key, digest);
  }

  // The objects the base preview (intent.base) references: the keys uploads read first.
  async function previewReferences(intent: PublishIntent): Promise<Set<string>> {
    const baseId = required(intent.base, 'base', intent).site_release;
    if (baseId === null) return new Set();
    const sr = await readRecord('site-release', siteReleaseKey(baseId, PREVIEW_PREFIX));
    return referencedObjects(
      await readRecord('content-release', contentReleaseKey(sr.content_release, PREVIEW_PREFIX)),
      PREVIEW_PREFIX,
    );
  }

  return { copyToPreview, requireLiveMedia, previewReferences };
}

/**
 * Whether the content-addressed object at `key` is named by a trusted base (trustedBaseObjects), so this
 * operation does not check it. A `preview/` copy was verified by its SHA-256 when the base stored it, and the
 * session counts it as verified. A shared media key may have been trusted there by its size only
 * (upload-session.ts head first): it is reused, never counted as verified, so a later digest check still reads it.
 */
export function trustObject(
  key: string,
  digest: string,
  session: UploadSession,
  trusted: ReadonlySet<string>,
): boolean {
  if (!trusted.has(key)) return false;
  if (!isSharedMediaKey(key)) session.markVerified(key, digest);
  timings.count('preview.base.trusted');
  return true;
}

/** Every object of the kept entries, once per key, with the entry that lists it. */
function keptObjects(kept: PreviewComposition['kept']) {
  const ofCatalog = catalogKeysOf(kept.map(({ entry }) => entry));
  return uniqueByKey(
    kept.flatMap(({ path: entryPath, entry }) =>
      entryObjectKeys(entry, PREVIEW_PREFIX).map((object) => {
        const isOfCatalog = ofCatalog.has(object.key);
        return { ...object, isOfCatalog, entryPath, entry };
      }),
    ),
  );
}

/**
 * Whether a kept object is in the store as addressed. Content-addressed: checked without its bytes when the
 * store's ETag proves them, else read and compared; with verifyExisting (FOLIWAKE_VERIFY_EXISTING=1) always
 * read and compared. Without an address it only has to exist.
 */
async function keptObjectStatus(
  store: Store,
  { key, digest, isOfCatalog }: { key: string; digest: string | null; isOfCatalog: boolean },
  verifyExisting: boolean,
): Promise<'same' | 'different' | 'missing'> {
  if (digest === null) return (await store.get(key)).status === 'ok' ? 'same' : 'missing';
  const etag = verifyExisting ? null : knownContentEtag(digest);
  if (!isSharedMediaKey(key)) return (await checkStoredBytes(store, key, digest, etag)).status;
  return (await checkSharedMedia(store, { key, digest, isOfCatalog }, etag)).status;
}

/**
 * What a preview keeps from its base without writing it again must be in the store as addressed.
 * A base preview this state database committed is trusted (fast preview, E2): its operation wrote,
 * copied or verified every object it names before its CAS, by the same rule all the way down, and
 * nothing removes preview objects while a release names them. Any other base (another server's,
 * a restored database's, a migration's) is verified object by object.
 */
export function previewChecks(
  { store }: PublisherCore,
  {
    forEachBounded,
    previewRecorded,
    verifyExisting,
  }: Pick<PublisherSteps, 'forEachBounded' | 'verifyExisting'> &
    Pick<ReturnType<typeof reviewedPreviews>, 'previewRecorded'>,
) {
  // The preview/ Markdown object an inherited entry names must hold the bytes its address names.
  // Verified through the operation's upload session (one read + SHA-256 per key per operation,
  // shared with the kept-entry checks), so the object is not read twice.
  async function verifyInherited(
    inherited: PreviewComposition['inherited'],
    session: UploadSession,
    trusted: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    await forEachBounded(inherited, async ({ path: entryPath, entry }) => {
      if (entry.markdown === undefined) return;
      const key = markdownKey(entry.markdown);
      if (trustObject(key, entry.markdown, session, trusted)) return;
      timings.count('preview.markdown.verified');
      if (!(await session.verifyExisting(key, entry.markdown))) {
        throw new PublishError(
          'PUBLISH_PREVIEW_OBJECT_MISSING',
          `The current preview's Markdown of page "${entry.page_id}" (${entryPath}) at ${key} is missing from the store or not the bytes its address names. Include "${entry.page_id}" in this update or run a full preview. The preview is unchanged.`,
        );
      }
    });
  }

  // Every body and media object of the kept entries must be present with the bytes its content
  // address names: the body under preview/, media at the key the entry lists (shared or preview/).
  // A trusted base's objects are not checked, except, with verifyExisting, its shared media keys:
  // the base may have trusted them by their size only.
  async function verifyKept(
    kept: PreviewComposition['kept'],
    session: UploadSession,
    base: SiteReleaseId | null = null,
  ): Promise<void> {
    const trustedBase = base !== null && kept.length > 0 && previewRecorded(base);
    if (trustedBase && !verifyExisting) {
      timings.count('preview.kept.trusted', kept.length);
      return;
    }
    const objects = keptObjects(kept).filter(({ key }) => !trustedBase || isSharedMediaKey(key));
    await forEachBounded(objects, async ({ key, digest, isOfCatalog, entryPath, entry }) => {
      // this operation read and checked these bytes already
      if (digest !== null && session.verified(key, digest)) return;
      const found = await keptObjectStatus(store, { key, digest, isOfCatalog }, verifyExisting);
      timings.count('preview.kept.verified');
      if (found !== 'same') {
        throw new PublishError(
          'PUBLISH_PREVIEW_OBJECT_MISSING',
          `The current preview's page "${entry.page_id}" (${entryPath}) references ${key}, which is ${found === 'missing' ? 'missing from the store' : 'not the bytes its address names'}; it cannot be kept. Include "${entry.page_id}" in this update or run a full preview. The preview is unchanged.`,
        );
      }
      if (digest !== null) session.markVerified(key, digest);
    });
  }

  // The objects of the base preview this operation may rely on without reading them: every object
  // the base's content release names (`references`) when this state database committed the base,
  // else none. The same proof as for kept entries (above); it lives in the state database, so it
  // holds for every process that opens it (server, CLI, after a restart). The base is the preview
  // ref this operation read; its CAS fails if that ref changed meanwhile.
  // verifyExisting: shared media keys are left out, since the base may have trusted them by their size only.
  function trustedBaseObjects(base: SiteReleaseId | null, references: ReadonlySet<string>): ReadonlySet<string> {
    if (base === null || references.size === 0) return new Set();
    if (!previewRecorded(base)) return new Set();
    return verifyExisting ? new Set([...references].filter((key) => !isSharedMediaKey(key))) : references;
  }

  return { verifyInherited, verifyKept, trustedBaseObjects };
}
