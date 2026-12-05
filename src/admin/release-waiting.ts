// The pages already fetched from the sources but not yet in the preview: a sync (the CLI's push, a
// `source sync`, a source's own update) selected a newer snapshot than the one the preview was built
// from. Counted by page between the two snapshots, as a preview job counts its own changes
// (preview-changes.ts). Read-only: the snapshot manifests in the site's state folder.
import type { SourceInputs } from '../operations/source-inputs.js';
import { type SnapshotId, type SourceSite, readManifest } from '../sources/snapshots.js';
import { syncChanges } from './preview-changes.js';

/** Pages fetched but not in the preview, per source that has any; null when it cannot be told. */
export interface WaitingPages {
  /** Pages changed, added or removed in the selected snapshots since the preview's ones. */
  pages: number;
  /** The sources whose selected snapshot is newer than the preview's. */
  sources: string[];
}

const itemsOf = async (site: Pick<SourceSite, 'stateDir'>, source: string, snapshot: string | undefined) =>
  snapshot === undefined ? [] : (await readManifest(site, source, snapshot as SnapshotId)).items;

async function sourceWaiting(
  site: Pick<SourceSite, 'stateDir'>,
  source: string,
  before: string | undefined,
  after: string,
) {
  const changes = syncChanges(await itemsOf(site, source, before), await itemsOf(site, source, after), [], null);
  return [...changes.changed, ...changes.added, ...changes.removed];
}

/**
 * What waits between the preview's snapshots (`inputs`) and the selected ones; null when the preview's
 * snapshots are not recorded or a manifest cannot be read.
 */
export async function waitingPages(
  site: Pick<SourceSite, 'stateDir'>,
  inputs: SourceInputs | null,
  selections: SourceInputs,
): Promise<WaitingPages | null> {
  if (inputs === null) return null;
  const newer = Object.keys(selections).filter((id) => inputs[id]?.snapshot !== selections[id]?.snapshot);
  try {
    const pages = new Set<string>();
    for (const id of newer.sort()) {
      for (const page of await sourceWaiting(site, id, inputs[id]?.snapshot, selections[id].snapshot)) pages.add(page);
    }
    return { pages: pages.size, sources: newer };
  } catch {
    return null;
  }
}
