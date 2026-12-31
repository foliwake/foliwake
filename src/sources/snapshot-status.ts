// Stale sources and the source summary (snapshots.ts): latest attempts against the selected snapshots.
import { SourceError } from './config.js';
import type { IdentityState } from './identity.js';
import type { PluginRegistry } from './registry.js';
import { type AttemptStatus, type FailedItem, readLatestAttempts } from './attempts.js';
import { type SnapshotId, type SourceSite, isWorkingFolder, readManifest, readSelection } from './snapshot-records.js';
import type { NotReread } from './scoped.js';

/** A snapshot-mode source whose latest sync was not accepted while an older snapshot stays selected. */
export interface StaleSource {
  source: string;
  attempt: number;
  status: AttemptStatus;
  code: string | null;
  finished_at: string | null;
  selected: { snapshot: SnapshotId; sequence: number; selected_at: string } | null;
  failed_items: FailedItem[];
  /** The failure concerns the whole source (discovery, budget, plugin), not single items. */
  whole: boolean;
  /** Disabled (`enabled: false`): its kept snapshot is used without being named in `useSelected`. */
  disabled: boolean;
}

const NOT_ACCEPTED: readonly AttemptStatus[] = ['rejected', 'failed', 'cancelled', 'not-selected'];

/** The stale snapshot-mode sources of a site (latest finished attempt newer than the selection and not accepted). */
export async function staleSources(site: SourceSite): Promise<StaleSource[]> {
  const attempts = await readLatestAttempts(site.dbPath, site.id);
  const out: StaleSource[] = [];
  for (const source of site.sources) {
    if (isWorkingFolder(source)) continue;
    const finished = attempts.get(source.id)?.latestFinished;
    if (!finished || !NOT_ACCEPTED.includes(finished.status) || finished.code === 'SOURCE_SUPERSEDED') continue;
    const selection = await readSelection(site, source.id);
    if (selection && selection.sequence >= finished.sequence) continue;
    out.push({
      source: source.id,
      attempt: finished.sequence,
      status: finished.status,
      code: finished.code,
      finished_at: finished.finished_at,
      selected: selection
        ? { snapshot: selection.snapshot, sequence: selection.sequence, selected_at: selection.selected_at }
        : null,
      failed_items: finished.failed_items,
      // A truncated list can hide failed pages: the whole source counts as failed.
      whole: finished.failed_items.length === 0 || finished.truncated,
      disabled: !source.enabled,
    });
  }
  return out;
}

/** Why a stale source's older snapshot is used: it is disabled, or `--use-selected` names it. */
function keptWarning(s: StaleSource, kept: string): string {
  const latest = `its latest sync (attempt ${s.attempt}, ${s.code ?? s.status}) was not accepted`;
  if (s.disabled) return `source "${s.source}" is disabled: its pages come from its kept ${kept}; ${latest}.`;
  return `source "${s.source}": using the previously accepted ${kept} explicitly (--use-selected); ${latest}.`;
}

/**
 * No silent substitution: a requested page of a stale source is
 * refused with SOURCE_SYNC_REJECTED unless that source is named in
 * `useSelected` (explicitly publish the previously accepted version).
 * `requested` null = every page (preview default): then any stale source not
 * named refuses. A disabled source counts as named: its kept snapshot is what
 * it has. Pages map to sources through the persisted bindings.
 */
export function refuseStalePages({
  stale,
  requested,
  state,
  useSelected,
  channel,
  notReread = [],
}: {
  stale: readonly StaleSource[];
  requested: readonly string[] | null;
  state: Pick<IdentityState, 'bindings'>;
  useSelected: readonly string[];
  channel: 'live' | 'preview';
  notReread?: readonly NotReread[];
}): { warnings: string[] } {
  // F1+F2 (W5): a page kept from the base snapshot without a new read is never verified for a live publication.
  // Shared by every publish path (Drupal publish-reviewed and admin publish through runContentOperation, the CLI
  // `publish` command), before the publisher is opened: nothing is written, live is unchanged. Pages that are not
  // selected (requested) never block; `requested === null` (every page) includes all of them. Any channel other
  // than 'preview' counts as live (fail closed). --use-selected does not override it.
  if (channel !== 'preview' && notReread.length) {
    const wanted = requested === null ? null : new Set(requested);
    const blocked = notReread.filter((p) => wanted === null || wanted.has(p.page_id));
    if (blocked.length) {
      throw new SourceError(
        'SOURCE_PAGE_NOT_REREAD',
        `${blocked.map((p) => `${p.path} (page ${p.page_id}, source "${p.source}")`).join(', ')} ${blocked.length === 1 ? 'was' : 'were'} not read again by the latest sync of ${[...new Set(blocked.map((p) => `"${p.source}"`))].join(', ')} (a scoped update kept ${blocked.length === 1 ? 'it' : 'them'} from the previous snapshot), so ${blocked.length === 1 ? 'it is' : 'they are'} not verified for publication. Update ${blocked.length === 1 ? 'that page' : 'those pages'} (or run a full sync of the source), review, then publish. Nothing was changed.`,
      );
    }
  }
  const problems: string[] = [];
  const warnings: string[] = [];
  const bound = new Map(state.bindings.map((binding) => [binding.page_id, binding]));
  for (const s of stale) {
    const kept = s.selected
      ? `snapshot ${s.selected.snapshot} from ${s.selected.selected_at}`
      : 'nothing (no snapshot is selected)';
    const pagesOf =
      requested === null
        ? []
        : requested.filter((id) => bound.get(id)?.source === s.source);
    if (s.disabled || useSelected.includes(s.source)) {
      if (requested === null || pagesOf.length) warnings.push(keptWarning(s, kept));
      continue;
    }
    const failedNatives = new Set(s.failed_items.map((f) => f.native_id));
    const failed =
      requested === null
        ? null
        : pagesOf.filter(
            (id) =>
              s.whole ||
              failedNatives.has(bound.get(id)!.native_id), // a page of this source (pagesOf)
          );
    if (failed !== null && failed.length === 0) {
      if (pagesOf.length)
        warnings.push(
          `source "${s.source}": ${pagesOf.join(', ')} did not fail but come from its older ${kept}; its latest sync (attempt ${s.attempt}) was not accepted.`,
        );
      continue;
    }
    problems.push(
      `the latest sync of source "${s.source}" (attempt ${s.attempt}, ${s.code ?? s.status}) at ${s.finished_at ?? '?'} was not accepted${s.whole ? ' for the whole source' : ''}; publishing would silently use ${kept}${failed ? ` for ${failed.join(', ')}` : ''}. Either (1) sync "${s.source}" again (\`foliwake source sync --source ${s.source}\`), (2) name only pages of healthy sources explicitly, or (3) pass --use-selected ${s.source} to use the previously accepted version on purpose.`,
    );
  }
  if (problems.length) throw new SourceError('SOURCE_SYNC_REJECTED', `${problems.join(' ')} Nothing was changed.`);
  return { warnings };
}

// ---------------------------------------------------------------- summary

/** One row of `foliwake source list`. */
export interface SourceSummary {
  id: string;
  plugin: string;
  displayName: string;
  status: 'installed' | 'disabled' | 'planned' | 'unavailable' | 'unknown';
  /** Why the plugin cannot be used (planned, failed to load, not registered), or null. */
  problem: string | null;
  owns: string[];
  enabled: boolean;
  /** Reads its folder at command start (local Markdown) or its selected snapshot. */
  mode: 'working-folder' | 'snapshot';
  selected: {
    snapshot: SnapshotId;
    sequence: number;
    selected_at: string;
    /** False when the configuration changed after this snapshot was selected. */
    current: boolean;
    revision: string | null;
    items: number;
    warnings: number;
  } | null;
  latestAttempt: {
    sequence: number;
    status: AttemptStatus;
    code: string | null;
    finished_at: string | null;
    errors: number;
    truncated: boolean;
    runner: 'this-host' | 'foreign-host';
  } | null;
  /** The latest sync was not accepted; an older snapshot (or nothing) stays selected. */
  stale: boolean;
}

/** `registry` null: plugins were not loaded (status is 'unknown'). */
export async function summarizeSources(
  site: SourceSite,
  registry: PluginRegistry | null,
): Promise<{ site: string; sources: SourceSummary[] }> {
  const attempts = await readLatestAttempts(site.dbPath, site.id);
  const stale = new Set((await staleSources(site)).map((s) => s.source));
  const sources: SourceSummary[] = [];
  for (const source of site.sources) {
    const registered = registry?.get(source.plugin) ?? null;
    const plannedEntry = registered || !registry ? null : registry.plannedEntry(source.plugin);
    const disabledEntry = registered || !registry ? null : registry.disabledEntry(source.plugin);
    const state = registry?.stateOf(source.plugin) ?? 'unknown';
    const selection = await readSelection(site, source.id);
    let selected: SourceSummary['selected'] = null;
    if (selection) {
      const manifest = await readManifest(site, source.id, selection.snapshot);
      selected = {
        snapshot: selection.snapshot,
        sequence: selection.sequence,
        selected_at: selection.selected_at,
        current: selection.config_digest === source.configDigest,
        revision: manifest.revision,
        items: manifest.items.length,
        warnings: manifest.diagnostics.warnings,
      };
    }
    const latest = attempts.get(source.id)?.latest ?? null;
    sources.push({
      id: source.id,
      plugin: source.plugin,
      displayName:
        source.displayName ??
        registered?.descriptor.displayName ??
        disabledEntry?.displayName ??
        plannedEntry?.displayName ??
        source.plugin,
      status: state === 'unregistered' ? 'unavailable' : state,
      problem: registry && !registered ? registry.unavailableReason(source.plugin) : null,
      owns: [...source.owns],
      enabled: source.enabled,
      mode: isWorkingFolder(source) ? 'working-folder' : 'snapshot',
      selected,
      latestAttempt: latest
        ? {
            sequence: latest.sequence,
            status: latest.status,
            code: latest.code,
            finished_at: latest.finished_at,
            errors: latest.errors,
            truncated: latest.truncated,
            runner: latest.runner,
          }
        : null,
      stale: stale.has(source.id),
    });
  }
  return { site: site.id, sources };
}
