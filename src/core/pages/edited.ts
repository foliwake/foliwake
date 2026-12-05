// The pages whose source changed after the preview was built: a sync selected a newer snapshot than the
// one the preview recorded, and the page differs between the two (added, changed or removed), as the
// release view counts what waits (src/admin/release-waiting.ts). Local reads only: the selection files
// and the snapshot manifests in the site's state folder. Edits not fetched yet are `sources.pending`'s.
import type { SourceInputs } from '../../operations/source-inputs.js';
import {
  type SnapshotId,
  type SourceSite,
  isWorkingFolder,
  readManifest,
  readSelection,
} from '../../sources/snapshots.js';

/** Source ID → its selected snapshot now (snapshot-mode sources that have one). */
export type Selections = Record<string, string>;

export interface Edited {
  /** False when it cannot be told: the preview's snapshots are not recorded, or a manifest is unreadable. */
  known: boolean;
  pages: ReadonlySet<string>;
}

const UNKNOWN: Edited = { known: false, pages: new Set() };

/** The selected snapshots now; null when a selection file cannot be read. */
export async function readSelections(site: Pick<SourceSite, 'stateDir' | 'sources'>): Promise<Selections | null> {
  const out: Selections = {};
  try {
    for (const source of site.sources) {
      if (isWorkingFolder(source)) continue;
      const selection = await readSelection(site, source.id);
      if (selection) out[source.id] = selection.snapshot;
    }
  } catch {
    return null;
  }
  return out;
}

type Items = ReadonlyArray<{ native_id: string; page_id: string; path: string; digest: string }>;

async function itemsOf(site: Pick<SourceSite, 'stateDir'>, source: string, snapshot: string | undefined) {
  return snapshot === undefined ? [] : (await readManifest(site, source, snapshot as SnapshotId)).items;
}

/** Page IDs added, changed (digest or path) or removed between two snapshots of one source. */
function changedPages(before: Items, after: Items, into: Set<string>): void {
  const was = new Map(before.map((item) => [item.native_id, item]));
  const now = new Set(after.map((item) => item.native_id));
  for (const item of after) {
    const old = was.get(item.native_id);
    if (!old || old.digest !== item.digest || old.path !== item.path) into.add(item.page_id);
  }
  for (const item of before) if (!now.has(item.native_id)) into.add(item.page_id);
}

/** The pages that wait between the preview's snapshots (`inputs`) and the selected ones (`selections`). */
export async function editedPages(
  site: Pick<SourceSite, 'stateDir'>,
  inputs: SourceInputs | null,
  selections: Selections | null,
): Promise<Edited> {
  if (inputs === null || selections === null) return UNKNOWN;
  const pages = new Set<string>();
  try {
    for (const [source, snapshot] of Object.entries(selections)) {
      const before = inputs[source]?.snapshot;
      if (before === snapshot) continue;
      changedPages(await itemsOf(site, source, before), await itemsOf(site, source, snapshot), pages);
    }
  } catch {
    return UNKNOWN;
  }
  return { known: true, pages };
}
