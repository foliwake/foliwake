// composePreview, moved from index.ts: the entries of a preview operation — copies of live, the entries
// a selected update keeps from the current preview (preview-keep.ts), and the prepared pages.
import type { PublishIntent, SelectedPage, SnapshotEntry } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LiveState } from './live-state.js';
import { type PreviewComposition, reconcile, refuseKeptDialects } from './preview-compose.js';
import { asLiveEntry, inheritedMarkdown } from './preview-entries.js';
import { type PreviewKeepSteps, previewKeep } from './preview-keep.js';
import { type PreviewPolicySteps, previewPolicies } from './preview-policies.js';
import type { PublisherCore } from './publisher-core.js';
import { readerRules } from './reader-rules.js';
import {
  type ContentEntry,
  type ContentReleaseRecord,
  type SiteReleaseRecord,
  HTML_CONTRACT,
  entryDigest,
  findEntry,
} from './records.js';
import type { PublisherSteps } from './step-types.js';

// Each prepared page as the base preview had it (`absent` when it had none), checked again on a rebase.
function selectionOf(snapshot: readonly SnapshotEntry[], baseCr: ContentReleaseRecord | null): SelectedPage[] {
  return snapshot.map((s): SelectedPage => {
    const found = baseCr ? findEntry(baseCr, s.page_id) : null;
    return {
      page_id: s.page_id,
      base_entry: found && baseCr ? entryDigest(asLiveEntry(found.entry), baseCr.html_contract) : 'absent',
      base_path: found?.path ?? null,
      snapshot_entry: entryDigest(s.entry, HTML_CONTRACT),
    };
  });
}

/** What a preview's entries are composed of. */
interface Parts {
  snapshot: readonly SnapshotEntry[];
  selectedIds: ReadonlySet<string>;
  kept: PreviewComposition['kept'];
  baseCr: ContentReleaseRecord | null;
}

// Copies of live (with the base preview's Markdown they inherit), then kept entries, then the prepared
// pages; a path owned by another page is refused.
function assembleEntries(intent: PublishIntent, live: LiveState, parts: Parts): PreviewComposition {
  const { snapshot, selectedIds, kept, baseCr } = parts;
  const keptIds = new Set(kept.map((k) => k.entry.page_id));
  refuseKeptDialects(intent, live, selectedIds, kept);
  const entries: Record<string, ContentEntry> = {};
  const fromLive: ContentEntry[] = [];
  const inherited: PreviewComposition['inherited'] = [];
  for (const [entryPath, entry] of Object.entries(live.cr.entries)) {
    if (selectedIds.has(entry.page_id) || keptIds.has(entry.page_id)) continue;
    const markdown = baseCr ? inheritedMarkdown(baseCr, entryPath, entry, live.cr.html_contract) : null;
    entries[entryPath] = markdown ? { ...entry, markdown } : entry; // its media keys are shared: listed as they are
    if (markdown) inherited.push({ path: entryPath, entry: entries[entryPath] });
    fromLive.push(entry);
  }
  for (const k of kept) {
    const owner = entries[k.path];
    if (owner) {
      throw reconcile(
        `Path ${k.path} of the unpublished preview page "${k.entry.page_id}" is now owned by live page "${owner.page_id}". Include "${k.entry.page_id}" in this update (or run a full preview) so its path is checked again.`,
      );
    }
    entries[k.path] = k.entry;
  }
  for (const s of snapshot) {
    const owner = entries[s.path];
    if (owner && owner.page_id !== s.page_id) {
      const holder = keptIds.has(owner.page_id) ? 'the unpublished preview page' : 'live page';
      throw new PublishError(
        'PUBLISH_PATH_TAKEN',
        `Path ${s.path} is owned by ${holder} "${owner.page_id}"; page "${s.page_id}" cannot take it in the preview. Include "${owner.page_id}" in the preview or move it first.`,
      );
    }
    entries[s.path] = s.entry;
  }
  return { entries, fromLive, kept, inherited };
}

export type PreviewCompositionSteps = PreviewKeepSteps & PreviewPolicySteps & Pick<PublisherSteps, 'chromeOf'>;

/** composePreview: the entries of a preview operation. */
export function previewComposition(core: PublisherCore, steps: PreviewCompositionSteps) {
  const { keepFromBase } = previewKeep(core, steps);
  const refuseMixedPolicies = previewPolicies(core, steps);
  const { checkPreviewReaderPages } = readerRules(steps);

  // The content of a preview operation (releases contract §3.4, preview-preserve amendment):
  // - `full`, or no preview yet: current live entries + every prepared page (unchanged rule);
  // - `selected` with a current preview (intent.base): that preview's entries with the prepared
  //   pages replaced (an alias move drops the old path); its other entries are kept or follow
  //   live (preview-keep.ts).
  // On a rebase (`recheck`) every prepared page must still be as this operation found it in the
  // preview (or already be its new version), else PUBLISH_CONFLICT: another update changed it.
  async function composePreview(
    intent: PublishIntent,
    live: LiveState,
    { recheck = false }: { recheck?: boolean } = {},
  ): Promise<PreviewComposition> {
    const snapshot = required(intent.snapshot, 'snapshot', intent);
    const selectedIds = new Set(snapshot.map((s) => s.page_id));
    const baseId = required(intent.base, 'base', intent).site_release;
    const selectedMode = intent.preview_mode === 'selected';
    let kept: PreviewComposition['kept'] = [];
    let baseSr: SiteReleaseRecord | null = null;
    let baseCr: ContentReleaseRecord | null = null;
    if (selectedMode && baseId !== null) {
      ({ kept, baseSr, baseCr } = await keepFromBase(intent, live, baseId, { selectedIds, recheck }));
    } else {
      delete intent.retained;
      delete intent.dropped;
      delete intent.kept_newer;
    }
    if (selectedMode) intent.preview_selected = selectionOf(snapshot, baseCr);
    const composition = assembleEntries(intent, live, { snapshot, selectedIds, kept, baseCr });
    await refuseMixedPolicies(intent, live, composition, baseSr);
    const recorded = live.sr.code_release;
    await checkPreviewReaderPages(composition.entries, { compiled: intent.preview_code ?? recorded, recorded });
    return composition;
  }

  return { composePreview };
}
