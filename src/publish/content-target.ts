// The target of a live content operation, moved from index.ts: the new content release built from the
// CURRENT live entries plus the intent's selected changes (§6 selected-page rule), checked against the
// code it will go live with, and its records uploaded; the classification of the selected pages on a
// rebase; and the component check of entries against a code release.
import type { ComponentDescriptor } from '@foliwake/release-formats/descriptor';
import { putContentRelease, putSiteRelease } from '@foliwake/versioned-repository/foliwake-records';

import { assertComponentsDeclared, assertTemplateRules, readCodeDescriptor } from './code.js';
import { chromeChanged } from './chrome-purge.js';
import { codeChangeWarnings } from './compilation-code.js';
import type { PublishIntent, SnapshotEntry } from './db.js';
import { PublishError } from './errors.js';
import { firstById, required } from './facts.js';
import type { IndexBuild } from './indexes.js';
import type { LinkedChange } from './language-links.js';
import { classifyLookups } from './lookup-selection.js';
import { type ReleaseIndexes, indexFields, indexScope } from './index-steps.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import { readerRules } from './reader-rules.js';
import { isSiteReleaseId } from './publisher-types.js';
import {
  type CodeReleaseId,
  type ContentEntry,
  type ContentReleaseRecord,
  type SiteReleaseId,
  type SiteReleaseRecord,
  HTML_CONTRACT,
  codeReleaseKey,
  contentReleaseId,
  contentReleaseKey,
  contentReleaseRecord,
  entryDigest,
  findEntry,
  newSiteReleaseId,
  siteReleaseKey,
  withoutMarkdown,
} from './records.js';
import type { PublisherSteps } from './step-types.js';
import type { Store } from '../store/types.js';

// Live content publication (a content-only release): a new or
// changed entry may only go live with a code release whose descriptor
// declares every component the entry uses — the HTML contract alone cannot
// show that an older code release lacks a newer component such as `lesson`.
// Checked before any upload and again in buildTarget against the code the
// entries will actually pair with (after a rebase, the newer code). Only the
// digest-checked descriptor is read, once per immutable code release ID.
// Preview is not checked against live code: preview code is chosen per branch
// when served, and the preview origin refuses an incompatible pair (409).
export function codeDeclarations(store: Store) {
  const descriptors = new Map<CodeReleaseId, ComponentDescriptor>(); // code ID -> component descriptor (immutable)

  async function assertCodeDeclares(codeRelease: CodeReleaseId, entries: readonly ContentEntry[]): Promise<void> {
    if (entries.length === 0) return;
    let descriptor = descriptors.get(codeRelease);
    if (!descriptor) {
      descriptor = await readCodeDescriptor(store, codeRelease);
      descriptors.set(codeRelease, descriptor);
    }
    assertComponentsDeclared(entries, descriptor, codeRelease);
  }

  return { assertCodeDeclares };
}

/** The operations whose target buildTarget builds. */
type TargetKind = 'content_publish' | 'unpublish' | 'collection_withdraw' | 'rollback_full';

/** What a target is built from: the content release, its code, and the paths it changes. */
interface TargetBasis {
  kind: TargetKind;
  crRecord: ContentReleaseRecord;
  codeRelease: CodeReleaseId;
  urls: Set<string>;
  allHtml: boolean;
  /** Entries this content publication adds or replaces. */
  changed: ContentEntry[];
  rollbackTarget: SiteReleaseId | null;
  /** rollback_full: the target's index manifest, as it is. */
  copiedIndexes: ReleaseIndexes;
}

/** The entries a content publish, an unpublish or a withdrawal (all of them) leaves on live, on the live code. */
function pageChanges(intent: PublishIntent, live: LiveState): Omit<TargetBasis, 'kind'> {
  const urls = new Set<string>();
  const changed: ContentEntry[] = [];
  const entries = structuredClone(live.cr.entries);
  if (intent.kind === 'content_publish') {
    const changes: SnapshotEntry[] = [];
    for (const snap of required(intent.snapshot, 'snapshot', intent)) {
      const current = findEntry(live.cr, snap.page_id);
      const same =
        current &&
        current.path === snap.path &&
        entryDigest(current.entry, live.cr.html_contract) === entryDigest(snap.entry, HTML_CONTRACT);
      if (same) continue; // already live (§6.4 no-op for this page)
      if (current) {
        delete entries[current.path];
        urls.add(current.path);
      }
      changes.push(snap);
    }
    for (const snap of changes) {
      const owner = entries[snap.path];
      if (owner && owner.page_id !== snap.page_id) {
        throw new PublishError(
          'PUBLISH_PATH_TAKEN',
          `Path ${snap.path} is owned by live page "${owner.page_id}"; page "${snap.page_id}" cannot take it. Unpublish or move "${owner.page_id}" first.`,
        );
      }
      // Preview Markdown never goes live (prepared live entries have none).
      entries[snap.path] = withoutMarkdown(snap.entry);
      urls.add(snap.path);
      changed.push(snap.entry);
    }
  } else {
    for (const pageId of intent.pages) {
      const current = findEntry(live.cr, pageId);
      if (!current) continue; // already absent (checked by the caller)
      delete entries[current.path];
      urls.add(current.path);
    }
  }
  const crRecord = contentReleaseRecord(entries, live.cr.html_contract);
  const codeRelease = live.sr.code_release;
  return { crRecord, codeRelease, urls, allHtml: false, changed, rollbackTarget: null, copiedIndexes: {} };
}

/** The selected pages against live: one in conflict (and where it moved), or whether all are satisfied. */
export type Classification =
  | {
      conflict: string;
      isCollection?: true;
      moved?: { from: string | null; to: string | null };
      allSatisfied?: undefined;
    }
  | { allSatisfied: boolean; conflict?: undefined; moved?: undefined };

// For each selected page: satisfied (live already equals the snapshot, path
// included), rebasable (live entry digest AND path still equal base_entry /
// base_path) or conflicting. The entry digest excludes the path, so a
// concurrent path-only change is caught by base_path alone.
export function classifySelected(intent: PublishIntent, live: LiveState): Classification {
  const selectedTable = intent.redirect_selection;
  const requested = selectedTable?.occupied?.result ?? selectedTable?.manifest?.digest;
  let allSatisfied = !selectedTable || requested === live.sr.redirects?.digest;
  const collections = classifyLookups(intent, live.sr);
  if (collections.conflict !== null) return { conflict: collections.conflict, isCollection: true };
  allSatisfied &&= collections.allSatisfied;
  const snapshotOf = firstById(intent.snapshot ?? []);
  for (const selected of intent.selected) {
    const found = findEntry(live.cr, selected.page_id);
    const current = found ? entryDigest(found.entry, live.cr.html_contract) : 'absent';
    const currentPath = found ? found.path : null;
    let satisfied = current === selected.snapshot_entry;
    if (satisfied && intent.kind === 'content_publish') {
      const snap = snapshotOf.get(selected.page_id);
      satisfied = currentPath === required(snap, `snapshot of ${selected.page_id}`, intent).path;
    }
    if (satisfied) continue;
    allSatisfied = false;
    if (current !== selected.base_entry) return { conflict: selected.page_id };
    // Intents written before base_path existed compare the digest only.
    if (selected.base_path !== undefined && currentPath !== selected.base_path) {
      return { conflict: selected.page_id, moved: { from: selected.base_path, to: currentPath } };
    }
  }
  return { allSatisfied };
}

export type TargetCodeSteps = Pick<PublisherSteps, 'blocksOf' | 'templatesOf' | 'referencesOf'> &
  Pick<PublisherSteps, 'policyOf' | 'chromeOf'> &
  Pick<PublisherSteps, 'checkDataLimit' | 'requireCatalogFiles'> &
  ReturnType<typeof codeDeclarations>;

/** The check of a target against the code it goes live with. */
export function targetCode({ readRecord }: PublisherCore, steps: TargetCodeSteps) {
  const { blocksOf, templatesOf, referencesOf, assertCodeDeclares, checkDataLimit, requireCatalogFiles } = steps;
  const { checkReaderPages } = readerRules(steps);

  // The code the target goes live with: its contract, its components and template rules, and the
  // block warnings of a rebase onto newer code. Returns its record.
  async function checkTargetCode(intent: PublishIntent, live: LiveState, basis: TargetBasis) {
    const { codeRelease, crRecord, changed } = basis;
    const cd =
      codeRelease === live.sr.code_release ? live.cd : await readRecord('code-release', codeReleaseKey(codeRelease));
    if (cd.html_contract !== crRecord.html_contract) {
      throw new PublishError(
        'INCOMPATIBLE_HTML_CONTRACT',
        `Content html_contract ${crRecord.html_contract} does not match code release ${codeRelease} (${cd.html_contract}).`,
      );
    }
    // The changed pages against the code they will go live with (after a
    // rebase, the newer code); pages already live were checked when that code
    // was promoted.
    if (intent.kind === 'content_publish') await assertCodeDeclares(codeRelease, changed);
    // The whole resulting page set against the final code, on every attempt. Unpublish only removes
    // pages and a full rollback restores a pair that was live, so neither can break a rule, and
    // neither should be blocked by one.
    if (intent.kind === 'content_publish') {
      assertTemplateRules(crRecord.entries, await templatesOf(codeRelease), codeRelease);
      await checkReaderPages(crRecord.entries, codeRelease);
      // Before the target's records: a rebased composition over the limit writes nothing and commits nothing.
      checkDataLimit(Object.values(crRecord.entries));
      await requireCatalogFiles(intent, Object.values(crRecord.entries));
    }
    // Rebased onto newer code than the pages were compiled with: say which site block definitions
    // and reference tables differ (a warning; making the code work with that HTML is the site's job).
    delete intent.block_warnings;
    const compiledWith = intent.compilation_code_release;
    if (intent.kind === 'content_publish' && compiledWith && codeRelease !== compiledWith) {
      const pack = await blocksOf(codeRelease);
      const warnings = codeChangeWarnings(changed, pack, (await referencesOf(codeRelease)).tables, codeRelease);
      if (warnings.length > 0) intent.block_warnings = warnings;
    }
    return cd;
  }

  return { checkTargetCode };
}

/** The change of a target as the links between languages see it (language-links.ts). */
function linkedChange(live: LiveState, { codeRelease, crRecord, urls, allHtml }: TargetBasis): LinkedChange {
  const before = { code: live.sr.code_release, entries: live.cr.entries };
  return { before, after: { code: codeRelease, entries: crRecord.entries }, urls, allHtml };
}

/** The target saved on the intent, and its records uploaded. */
export function targetRecords(
  core: PublisherCore,
  steps: Pick<
    PublisherSteps,
    'upload' | 'uploadIndexes' | 'verifyIndexes' | 'liveRedirects' | 'releaseSitemap' | 'liveLookups'
  >,
) {
  const { store, db, site, ts } = core;
  const { upload, uploadIndexes, verifyIndexes } = steps;

  // The target and its purge scope on the intent; the site release ID stored before any upload.
  function saveTarget(intent: PublishIntent, live: LiveState, basis: TargetBasis) {
    const crId = contentReleaseId(basis.crRecord);
    const srId = newSiteReleaseId();
    intent.target = {
      generation: live.ref.generation + 1,
      content_release: crId,
      code_release: basis.codeRelease,
      site_release: srId,
    };
    const urls = [...basis.urls].sort();
    intent.invalidation = { urls, all_html: basis.allHtml, state: 'not_started', attempts: 0 };
    db.saveIntent(intent, ts()); // site release ID stored before any upload
    return { crId, srId };
  }

  // The index objects, the content release and the site release, uploaded create-only; then `prepared`.
  async function writeTargetRecords(
    intent: PublishIntent,
    live: LiveState,
    basis: TargetBasis,
    builtIndexes: IndexBuild | null,
    releaseIndexes: ReleaseIndexes,
  ): Promise<void> {
    const { crId, srId } = saveTarget(intent, live, basis);
    const isRollback = basis.kind === 'rollback_full';
    const named = {
      ...(intent.collections?.length ? { collections: [...intent.collections] } : {}),
      ...(intent.withdrawal?.undo ? { undo: true as const } : {}),
    };
    const srRecord: SiteReleaseRecord = {
      schema: 'site-release/1',
      site,
      content_release: crId,
      code_release: basis.codeRelease,
      html_contract: basis.crRecord.html_contract,
      parent: live.srId,
      operation: { id: intent.operation_id, kind: basis.kind, pages: isRollback ? [] : [...intent.pages], ...named },
      created_at: ts(),
    };
    // Set by rollbackBasis for rollback_full.
    if (isRollback && basis.rollbackTarget !== null) srRecord.rollback_to = basis.rollbackTarget;
    if (isRollback) {
      await verifyIndexes(basis.copiedIndexes, '');
    } else {
      await uploadIndexes(builtIndexes, '');
    }
    await steps.liveRedirects(intent, srRecord, live, basis.crRecord.entries);
    await steps.releaseSitemap(intent, srRecord, live, basis.crRecord.entries);
    await steps.liveLookups(intent, srRecord, live.sr);
    Object.assign(srRecord, releaseIndexes);
    if (!isRollback) await upload(putContentRelease(store, 'live', crId, basis.crRecord), intent);
    await upload(putSiteRelease(store, 'live', srId, srRecord), intent);
    db.saveIntent(intent, ts(), 'prepared');
  }

  return { writeTargetRecords };
}

export type ContentTargetSteps = TargetCodeSteps &
  Pick<PublisherSteps, 'releaseSitemap' | 'refreshLinkedPages' | 'liveLookups'> &
  Pick<PublisherSteps, 'upload' | 'prepareIndexes' | 'uploadIndexes' | 'verifyIndexes' | 'chromeOf' | 'liveRedirects'>;

/** buildTarget: the target of a content publish, an unpublish, a withdrawal or a full rollback. */
export function contentTarget(core: PublisherCore, steps: ContentTargetSteps) {
  const { readRecord } = core;
  const { prepareIndexes, chromeOf } = steps;
  const { checkTargetCode } = targetCode(core, steps);
  const { writeTargetRecords } = targetRecords(core, steps);

  // A full rollback: the target's content and code as they were, every differing path refreshed.
  async function rollbackBasis(intent: PublishIntent, live: LiveState): Promise<Omit<TargetBasis, 'kind'>> {
    const urls = new Set<string>();
    const copiedIndexes: ReleaseIndexes = {};
    const rollbackTo = intent.rollback_to;
    if (!isSiteReleaseId(rollbackTo)) {
      // Validated by rollback().
      throw new TypeError(`operation ${intent.operation_id}: rollback_to ${rollbackTo} is not a site release ID`);
    }
    const targetSr = await readRecord('site-release', siteReleaseKey(rollbackTo));
    const crRecord = await readRecord('content-release', contentReleaseKey(targetSr.content_release));
    const codeRelease = targetSr.code_release;
    if (targetSr.indexes) copiedIndexes.indexes = targetSr.indexes;
    const all = new Set([...Object.keys(crRecord.entries), ...Object.keys(live.cr.entries)]);
    for (const p of all) {
      const a = live.cr.entries[p];
      const b = crRecord.entries[p];
      if (!a || !b || entryDigest(a, live.cr.html_contract) !== entryDigest(b, crRecord.html_contract)) urls.add(p);
    }
    const allHtml = codeRelease !== live.sr.code_release;
    return { crRecord, codeRelease, urls, allHtml, changed: [], rollbackTarget: rollbackTo, copiedIndexes };
  }

  async function basisOf(intent: PublishIntent, live: LiveState): Promise<TargetBasis> {
    const { kind } = intent;
    switch (kind) {
      case 'content_publish':
      case 'unpublish':
      case 'collection_withdraw':
        return { kind, ...pageChanges(intent, live) };
      case 'rollback_full':
        return { kind, ...(await rollbackBasis(intent, live)) };
      default:
        throw new TypeError(`buildTarget: unsupported kind ${kind}`);
    }
  }

  // Every page shows the site's header and footer fragments: a change to one refreshes all HTML.
  async function touchesChrome(live: LiveState, basis: TargetBasis): Promise<boolean> {
    const before = { chrome: await chromeOf(live.sr.code_release), entries: live.cr.entries };
    const after = { chrome: await chromeOf(basis.codeRelease), entries: basis.crRecord.entries };
    return chromeChanged(before, after, basis.urls);
  }

  // Builds the new content release from the CURRENT live entries plus the
  // intent's selected changes (§6 selected-page rule), uploads records, and
  // records `prepared`. Throws PublishError for conflicts in the data.
  async function buildTarget(intent: PublishIntent, live: LiveState): Promise<void> {
    const basis = await basisOf(intent, live);
    if (!basis.allHtml) basis.allHtml = await touchesChrome(live, basis);
    const cd = await checkTargetCode(intent, live, basis);
    await steps.refreshLinkedPages(intent, linkedChange(live, basis));
    // Query indexes of the final pair (a full rollback copies the target's, verified below),
    // and their purge scope against the base, saved with the target before commit_pending.
    const isRollback = intent.kind === 'rollback_full';
    const entries = basis.crRecord.entries;
    const code = { id: basis.codeRelease, record: cd };
    const builtIndexes = isRollback ? null : await prepareIndexes({ channel: 'live', entries, code });
    const releaseIndexes = isRollback ? basis.copiedIndexes : indexFields(builtIndexes);
    for (const target of indexScope(live.sr, releaseIndexes)) basis.urls.add(target);
    await writeTargetRecords(intent, live, basis, builtIndexes, releaseIndexes);
  }

  return { buildTarget };
}
