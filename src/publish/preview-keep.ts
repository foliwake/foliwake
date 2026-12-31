// The entries a `selected` preview update keeps from the current preview (preview-preserve amendment),
// moved from index.ts composePreview: entries of other pages are kept as they are — body, media and
// provenance — unless they are copies of live (then they follow current live, so a page unpublished
// meanwhile is not resurrected) or their page is no longer in any source (dropped, recorded). An
// unpublished preview edit of a page whose live entry changed since that preview was prepared is refused
// (PUBLISH_PREVIEW_RECONCILE), never guessed.
import type { codeDeclarations } from './content-target.js';
import type { PublishIntent, RetainedEntry, SnapshotEntry } from './db.js';
import type { IntentFacts } from './intent-facts.js';
import { PublishError } from './errors.js';
import type { reviewedPreviews } from './expected-version.js';
import { required, snapshotsById } from './facts.js';
import type { LiveState } from './live-state.js';
import { type PreviewComposition, preparedByOf, reconcile } from './preview-compose.js';
import { asLiveEntry } from './preview-entries.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type ContentEntry,
  type ContentReleaseRecord,
  type PlacedEntry,
  type SiteReleaseId,
  type SiteReleaseRecord,
  PREVIEW_PREFIX,
  contentReleaseKey,
  entryDigest,
  findEntry,
  isSharedMediaKey,
  siteReleaseKey,
} from './records.js';
import type { PublisherSteps } from './step-types.js';
import { canonicalJson } from '../shared/canonical.js';

/** The base preview of a selected update, and the live content it was prepared from. */
interface BasePreview {
  id: SiteReleaseId;
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
  /** Live content when the base preview was prepared. */
  l0: ContentReleaseRecord;
}

/** What the base preview's other entries become: kept, dropped, or kept although newer than the pin. */
interface KeptEntries {
  kept: PreviewComposition['kept'];
  retained: RetainedEntry[];
  dropped: string[];
  keptNewer: string[];
}

/** Whether the pinned preview held exactly this entry (whole object). */
type KnownAtPin = (entryPath: string, entry: ContentEntry) => boolean;

// On a rebase (`recheck`) every prepared page must still be as this operation found it in the
// preview (or already be its new version), else PUBLISH_CONFLICT: another update changed it.
function recheckSelected(intent: PublishIntent, base: BasePreview, snapshot: readonly SnapshotEntry[]): void {
  const snapshotOf = snapshotsById(snapshot);
  for (const selected of required(intent.preview_selected, 'preview_selected', intent)) {
    const found = findEntry(base.cr, selected.page_id);
    const current = found ? entryDigest(asLiveEntry(found.entry), base.cr.html_contract) : 'absent';
    const snap = required(snapshotOf.get(selected.page_id), `snapshot of ${selected.page_id}`, intent);
    if (current === selected.snapshot_entry && found?.path === snap.path) continue; // already this version
    if (current !== selected.base_entry || (found?.path ?? null) !== (selected.base_path ?? null)) {
      throw new PublishError(
        'PUBLISH_CONFLICT',
        `Page "${selected.page_id}" changed in the preview while this update was prepared (preview ${base.id} has ${found ? `another version at ${found.path}` : 'no entry for it'}); this update was not applied, so that change is kept. Update the preview again.`,
      );
    }
  }
}

// A media key a preview entry may list: a shared `media/…` key, or a `preview/` key of an older preview.
function isPreviewMediaKey(key: string): boolean {
  return isSharedMediaKey(key) || key.startsWith(PREVIEW_PREFIX);
}

/** The facts one base preview entry is judged by. */
interface KeepContext {
  intent: PublishIntent;
  live: LiveState;
  base: BasePreview;
  selectedIds: ReadonlySet<string>;
  sources: ReadonlySet<string>;
  knownAtPin: KnownAtPin;
  baseIntent: IntentFacts | null;
}

// Each entry of the base preview: replaced, removed, a copy of live, dropped, or kept (checked).
function keepEntries({ intent, live, base, selectedIds, sources, knownAtPin, baseIntent }: KeepContext): KeptEntries {
  const out: KeptEntries = { kept: [], retained: [], dropped: [], keptNewer: [] };
  const { id: baseId, l0 } = base;
  const preparedBy = preparedByOf(baseIntent, baseId);
  for (const [entryPath, entry] of Object.entries(base.cr.entries)) {
    const pageId = entry.page_id;
    // Replaced by its prepared version (its old path goes with it), or removed (unpreview.ts).
    if (selectedIds.has(pageId) || intent.unpreview?.includes(pageId)) continue;
    if (!entry.media.every(isPreviewMediaKey)) {
      throw reconcile(
        `Preview ${baseId} lists media of page "${pageId}" that are neither shared media keys nor under ` +
          'preview/; it cannot be kept. Run a full preview (every page) instead.',
      );
    }
    const digest = entryDigest(asLiveEntry(entry), base.cr.html_contract);
    const atBase = findEntry(l0, pageId);
    const atLive = findEntry(live.cr, pageId);
    const sameAs = (found: PlacedEntry | null, cr: ContentReleaseRecord) =>
      found !== null && found.path === entryPath && entryDigest(found.entry, cr.html_contract) === digest;
    if (sameAs(atBase, l0) || sameAs(atLive, live.cr)) continue; // a copy of live: follows current live (absent there → removed)
    if (!sources.has(pageId)) {
      if (knownAtPin(entryPath, entry)) {
        out.dropped.push(pageId); // removed from its source after the pinned preview had it: it follows live, as in a full preview
        continue;
      }
      // Introduced or changed by a preview newer than this operation's pin (a concurrent update):
      // the older pin is no evidence that it was removed. Kept as it is, under the usual checks.
      out.keptNewer.push(pageId);
    }
    const liveUnchanged =
      atBase === null
        ? atLive === null
        : atLive !== null &&
          atLive.path === atBase.path &&
          entryDigest(atLive.entry, live.cr.html_contract) === entryDigest(atBase.entry, l0.html_contract);
    if (!liveUnchanged) {
      throw reconcile(
        `Page "${pageId}" changed on live (${atLive ? `now another version at ${atLive.path}` : 'unpublished'}) after the current preview ${baseId} was prepared, and that preview holds an unpublished edit of it at ${entryPath}. Keeping the edit could hide the live change and dropping it could lose the edit. Include "${pageId}" in this update (or run a full preview) to prepare it again from its source.`,
      );
    }
    out.kept.push({ path: entryPath, entry });
    out.retained.push({
      page_id: pageId,
      path: entryPath,
      entry: digest,
      from: baseId,
      prepared_by: preparedBy(pageId),
    });
  }
  return out;
}

export type PreviewKeepSteps = Pick<PublisherSteps, 'walkChain'> &
  Pick<ReturnType<typeof reviewedPreviews>, 'previewIntentOf'> &
  ReturnType<typeof codeDeclarations>;

/** The base preview's reads and the evidence of the pin. */
export function basePreviewReads({ readRecord }: PublisherCore, { walkChain }: Pick<PublisherSteps, 'walkChain'>) {
  async function readBase(baseId: SiteReleaseId, live: LiveState): Promise<BasePreview> {
    const baseSr = await readRecord('site-release', siteReleaseKey(baseId, PREVIEW_PREFIX));
    const base = await readRecord('content-release', contentReleaseKey(baseSr.content_release, PREVIEW_PREFIX));
    if (baseSr.preview_update === 'migration' && baseSr.code_release !== live.sr.code_release) {
      throw reconcile(
        `The current preview ${baseId} is a migration prepared for code ${baseSr.code_release}, which is not live; its pages cannot be kept. Commit the migration, or run a full preview instead.`,
      );
    }
    const liveAtBase = baseSr.live_site_release;
    if (!liveAtBase) {
      throw reconcile(
        `The current preview ${baseId} does not record the live release it was prepared from, so its unpublished edits cannot be told apart from copies of live. Run a full preview (every page) once; selected-page updates keep the other pages after that.`,
      );
    }
    const l0 =
      liveAtBase === live.srId
        ? live.cr
        : await readRecord(
            'content-release',
            contentReleaseKey((await readRecord('site-release', siteReleaseKey(liveAtBase))).content_release),
          );
    return { id: baseId, sr: baseSr, cr: base, l0 };
  }

  // The preview this operation read before it pinned its sources (on a rebase `base` is newer):
  // evidence only when the pinned preview is the base or one of its committed ancestors.
  async function pinEvidence(intent: PublishIntent, base: BasePreview): Promise<KnownAtPin> {
    const baseId = base.id;
    const pinnedId = intent.preview_pinned_base;
    const pinnedOnChain =
      pinnedId === undefined || pinnedId === null
        ? false
        : pinnedId === baseId || (await walkChain(baseId, pinnedId, PREVIEW_PREFIX)).reachedStop;
    const pinnedCr: ContentReleaseRecord | null =
      !pinnedOnChain || pinnedId === undefined || pinnedId === null
        ? null
        : pinnedId === baseId
          ? base.cr
          : await readRecord(
              'content-release',
              contentReleaseKey(
                (await readRecord('site-release', siteReleaseKey(pinnedId, PREVIEW_PREFIX))).content_release,
                PREVIEW_PREFIX,
              ),
            );
    // The pinned preview held exactly this entry (whole object), so the later pin's view of the sources applies to it.
    return (entryPath: string, entry: ContentEntry): boolean => {
      const pinned = pinnedCr?.entries[entryPath];
      return pinned !== undefined && canonicalJson(pinned) === canonicalJson(entry);
    };
  }

  return { readBase, pinEvidence };
}

/** keepFromBase: the base preview's entries this selected update keeps, recorded on the intent. */
export function previewKeep(core: PublisherCore, steps: PreviewKeepSteps) {
  const { previewIntentOf, assertCodeDeclares } = steps;
  const { readBase, pinEvidence } = basePreviewReads(core, steps);

  // Kept entries are paired with the code this preview names (current live code). When that
  // code changed since the base preview, they must still be renderable by it.
  async function checkKeptCode(base: BasePreview, live: LiveState, kept: KeptEntries['kept']): Promise<void> {
    if (base.sr.code_release === live.sr.code_release || kept.length === 0) return;
    try {
      await assertCodeDeclares(
        live.sr.code_release,
        kept.map((k) => k.entry),
      );
    } catch (error) {
      if (!(error instanceof PublishError)) throw error;
      throw new PublishError(
        'INCOMPATIBLE_HTML_CONTRACT',
        `Pages kept from preview ${base.id} cannot be shown with the current live code: ${error.message} Include those pages in the update or run a full preview. The preview is unchanged.`,
        { cause: error },
      );
    }
  }

  async function keepFromBase(
    intent: PublishIntent,
    live: LiveState,
    baseId: SiteReleaseId,
    { selectedIds, recheck }: { selectedIds: ReadonlySet<string>; recheck: boolean },
  ): Promise<{ kept: KeptEntries['kept']; baseSr: SiteReleaseRecord; baseCr: ContentReleaseRecord }> {
    const snapshot = required(intent.snapshot, 'snapshot', intent);
    const base = await readBase(baseId, live);
    if (recheck) recheckSelected(intent, base, snapshot);
    const sources = new Set(required(intent.source_pages, 'source_pages', intent));
    const knownAtPin = await pinEvidence(intent, base);
    const baseIntent = previewIntentOf(baseId);
    const context = { intent, live, base, selectedIds, sources, knownAtPin, baseIntent };
    const { kept, retained, dropped, keptNewer } = keepEntries(context);
    intent.retained = retained;
    intent.dropped = dropped.sort();
    intent.kept_newer = keptNewer.sort();
    await checkKeptCode(base, live, kept);
    return { kept, baseSr: base.sr, baseCr: base.cr };
  }

  return { keepFromBase };
}
