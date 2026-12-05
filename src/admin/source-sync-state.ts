// The content states of a source in the admin's site view: its sync state (the selected snapshot, or the
// failed latest attempt) and, for a `cli-push` source, whether anything was pushed to it yet.
import path from 'node:path';

import type { SourceConfig } from '../sources/config.js';
import { CLI_PUSH_ID, pushArrived } from '../sources/cli-push/index.js';
import type { SourceSummary } from '../sources/snapshots.js';

/** The pinned revision of a snapshot-mode source (its selected snapshot). */
export interface PinnedState {
  snapshot: string;
  sequence: number;
  /** Upstream revision (commit SHA, Drive version…) when the plugin reports one. */
  revision: string | null;
  at: string;
  items: number;
}

export type SyncState =
  | 'never'
  | ({ errors: number; current: boolean } & PinnedState)
  | { failed: true; at: string; reason: string; code: string | null; attempt: number; selected: PinnedState | null };

function pinned(summary: SourceSummary): PinnedState | null {
  const s = summary.selected;
  return s
    ? { snapshot: s.snapshot, sequence: s.sequence, revision: s.revision, at: s.selected_at, items: s.items }
    : null;
}

export function syncState(summary: SourceSummary | undefined): SyncState {
  if (!summary) return 'never';
  const latest = summary.latestAttempt;
  if (summary.stale && latest)
    return {
      failed: true,
      at: latest.finished_at ?? '',
      code: latest.code,
      attempt: latest.sequence,
      selected: pinned(summary),
      reason: `${latest.code ?? latest.status}: the latest sync (attempt ${latest.sequence}) was not accepted; ${latest.errors} error(s)${summary.selected ? `; snapshot ${summary.selected.snapshot} stays selected` : '; nothing is selected'}.`,
    };
  const selected = pinned(summary);
  if (selected && summary.selected) return { ...selected, errors: 0, current: summary.selected.current };
  return 'never';
}

/** `cli-push` source ID → whether a push has arrived (its folder of current pages exists). */
export async function pushedSources(sources: readonly SourceConfig[]): Promise<Map<string, boolean>> {
  const pushed = new Map<string, boolean>();
  for (const source of sources.filter((s) => s.plugin === CLI_PUSH_ID)) {
    const root = path.resolve(source.configDir, String(source.settings.root));
    pushed.set(source.id, await pushArrived(root));
  }
  return pushed;
}
