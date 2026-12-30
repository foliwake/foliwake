// The checks of bound pages before they go live (structured-content.md §6.7, §6.8):
//
// - A binding whose version or uses record the store no longer has, or a picture of the media catalog whose original
//   it no longer has (media-catalog.md §7.4), refuses the operation (PUBLISH_BINDING_UNAVAILABLE): checked before
//   every live write of a publication and before a migration commit. A full rollback serves stored objects, so it
//   needs only the asset uses records of the pages it changes.
// - A migration commit carries the entries of its reviewed preview: each bound version must answer under the rules of
//   the code it brings live (PUBLISH_COLLECTION_RULES_CHANGED); the preview made them so, and this checks it again.
// - A content publication that rebases onto other live code than it prepared its pages with: its pages were not
//   rendered under that code, so their versions must have that code's rules exactly.
// Code promotion and code rollback keep entries as they are and only warn (collection-warnings.ts).
//
// Entries without a binding read nothing more, so a site without collections and catalog pictures is unchanged.
import { bindingsOf } from '../bindings/records.js';
import { readUses } from '../bindings/store.js';
import { type AssetAvailability, assetAvailability } from '../catalog/index.js';
import { readCodeCollections } from '../collections/code-configs.js';
import { missingVersions } from '../collections/entity-objects.js';
import { codeCollection, versionFit, versionsByCollection } from '../collections/rules-fit.js';
import { readVersionRecord } from '../collections/version-store.js';
import { onceEach } from '../shared/once-each.js';
import type { Store } from '../store/types.js';
import { PublishError } from './errors.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, ContentEntry } from './records.js';
import type { PublisherSteps } from './step-types.js';

type BoundEntry = Pick<ContentEntry, 'page_id' | 'metadata'>;

/** The pages to name in a message: at most ten, and how many more. */
export function named(pages: readonly string[]): string {
  const listed = pages.slice(0, 10).join(', ');
  return pages.length > 10 ? `${listed} and ${pages.length - 10} more` : listed;
}

type ObjectStore = Pick<Store, 'get'> & Partial<Pick<Store, 'head'>>;
type ForEachBounded = PublisherSteps['forEachBounded'];

const NO_RECORD = 'the record of what it shows';

const quoted = (names: readonly string[]) => names.map((name) => `"${name}"`).join(', ');

/** Reads each record once: pages of one pass often share theirs. */
function recordsOnce(store: ObjectStore): Pick<Store, 'get'> {
  const once = onceEach<Awaited<ReturnType<Store['get']>>>();
  return { get: (key) => once(key, () => store.get(key)) };
}

/** Why the entities of an entry cannot go live now, or null: a bound version or the uses record is gone. */
async function missingEntities(records: Pick<Store, 'get'>, { metadata }: BoundEntry): Promise<string | null> {
  const binding = bindingsOf(metadata).entities;
  if (binding === undefined) return null;
  const missing = await missingVersions(records, binding.versions);
  if (missing.length > 0) return `the version of ${quoted(missing)} it shows`;
  return (await readUses(records, 'entities', binding.uses)) === null ? NO_RECORD : null;
}

/** Why the pictures and linked files of an entry cannot go live now, or null: a file or the uses record is gone. */
async function missingPictures(assets: AssetAvailability, { metadata }: BoundEntry): Promise<string | null> {
  if (metadata.assets === undefined) return null;
  const missing = await assets.missing(metadata.assets);
  if (missing === null) return NO_RECORD;
  return missing.length > 0 ? `the file of ${quoted(missing)}` : null;
}

/** What `check` finds missing in the entries, as a message names it; at most the store's limit of requests at once. */
async function problemsIn(
  entries: readonly BoundEntry[],
  forEachBounded: ForEachBounded,
  check: (entry: BoundEntry) => Promise<string | null>,
): Promise<string[]> {
  const found = new Map<BoundEntry, string>();
  await forEachBounded(entries, async (entry) => {
    const what = await check(entry);
    if (what !== null) found.set(entry, `"${entry.page_id}" (${what} is no longer stored)`);
  });
  return entries.flatMap((entry) => found.get(entry) ?? []);
}

/** Refuses entries whose bound objects the store no longer has (PUBLISH_BINDING_UNAVAILABLE). */
export async function refuseUnavailableBindings(
  store: ObjectStore,
  entries: readonly BoundEntry[],
  forEachBounded: ForEachBounded,
): Promise<void> {
  const [records, assets] = [recordsOnce(store), assetAvailability(store)];
  const check = async (entry: BoundEntry) =>
    (await missingEntities(records, entry)) ?? (await missingPictures(assets, entry));
  const problems = await problemsIn(entries, forEachBounded, check);
  if (problems.length === 0) return;
  throw new PublishError(
    'PUBLISH_BINDING_UNAVAILABLE',
    `These pages show entities or pictures, or link files, that can no longer be read: ${named(problems)}. ` +
      'Preview them again, review them, then publish. Nothing was published.',
  );
}

/**
 * Refuses a full rollback to entries whose asset uses records are gone: what they show could not be told any more.
 * No original is read: the rollback serves the variants the release already has.
 */
export async function refuseUnrecordedRollback(
  store: ObjectStore,
  entries: readonly BoundEntry[],
  forEachBounded: ForEachBounded,
): Promise<void> {
  const assets = assetAvailability(store);
  const problems = await problemsIn(entries, forEachBounded, async ({ metadata }) => {
    if (metadata.assets === undefined) return null;
    return (await assets.usesOf(metadata.assets)) === null ? NO_RECORD : null;
  });
  if (problems.length === 0) return;
  throw new PublishError(
    'PUBLISH_BINDING_UNAVAILABLE',
    `These pages of the release to go back to cannot be restored: ${named(problems)}. Roll back to another release, ` +
      'or preview and publish the pages again. Live is unchanged.',
  );
}

type CodeCore = Pick<PublisherCore, 'store' | 'readStoredRecord'>;

/** Whether a bound version of a collection fits the code's collection of that name (null: the code has none). */
type Fits = (name: string, version: string, code: ReturnType<typeof codeCollection>) => Promise<boolean>;

/** The collections whose bound versions do not fit `code`, each with the pages bound to them. */
async function unfitCollections(core: CodeCore, entries: readonly BoundEntry[], code: CodeReleaseId, fits: Fits) {
  const site = await readCodeCollections(core.store, code, core.readStoredRecord);
  const unfit: Array<{ name: string; pages: string[] }> = [];
  for (const [name, versions] of versionsByCollection(entries)) {
    const pages: string[] = [];
    for (const [version, bound] of versions) {
      if (!(await fits(name, version, codeCollection(site, name)))) pages.push(...bound);
    }
    if (pages.length > 0) unfit.push({ name, pages: [...new Set(pages)].sort() });
  }
  return unfit;
}

type Unfit = Awaited<ReturnType<typeof unfitCollections>>;
const listing = (unfit: Unfit) => unfit.map(({ name, pages }) => `"${name}" (pages ${named(pages)})`).join('; ');

const bound = (entries: Iterable<BoundEntry>) =>
  [...entries].filter((entry) => bindingsOf(entry.metadata).entities !== undefined);

/**
 * Refuses a migration commit whose reviewed entries are bound to versions that cannot answer under the rules of the
 * code it brings live (PUBLISH_COLLECTION_RULES_CHANGED). The migration preview binds only versions that can.
 */
export async function refuseUnfitBindings(core: CodeCore, entries: Iterable<BoundEntry>, code: CodeReleaseId) {
  const pages = bound(entries);
  if (pages.length === 0) return;
  const fits: Fits = async (name, version, at) => (await versionFit(core.store, name, version, at)).fits;
  const unfit = await unfitCollections(core, pages, code, fits);
  if (unfit.length === 0) return;
  const what = listing(unfit);
  throw new PublishError(
    'PUBLISH_COLLECTION_RULES_CHANGED',
    `Code release ${code} reads collections under rules that the versions these pages show cannot answer: ${what}. ` +
      'Prepare the migration again. Live is unchanged.',
  );
}

/** A version has exactly the rules of the code's collection. */
async function sameRules(core: CodeCore, version: string, at: ReturnType<typeof codeCollection>) {
  const record = (await readVersionRecord(core.store, version)) as { rules?: string } | null;
  return at !== null && record?.rules === at.digest;
}

/**
 * A content publication that rebases onto other live code than it prepared its pages with: their bound versions must
 * have the rules of that code exactly, else values its rules exclude or make private would go live, rendered under
 * other code (PUBLISH_COLLECTION_RULES_CHANGED). Null when they do; nothing is read when the code is the same or no
 * page is bound.
 */
export async function preparedRulesRefusal(
  core: CodeCore,
  entries: Iterable<BoundEntry>,
  prepared: CodeReleaseId,
  target: CodeReleaseId,
): Promise<PublishError | null> {
  const pages = bound(entries);
  if (prepared === target || pages.length === 0) return null;
  const changed = await unfitCollections(core, pages, target, (_name, version, at) => sameRules(core, version, at));
  if (changed.length === 0) return null;
  const what = listing(changed);
  return new PublishError(
    'PUBLISH_COLLECTION_RULES_CHANGED',
    `Live code changed to ${target} while these pages were prepared with code ${prepared}, and it reads these ` +
      `collections under other rules: ${what}. Nothing was published; publish the pages again.`,
  );
}
