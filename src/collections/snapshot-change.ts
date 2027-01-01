// Whether two snapshots of one source differ only in their raw tables (structured-content.md §6.7). A reviewed
// publication pins the snapshots its preview was built from; a sync that read only new table cells since then
// selects another snapshot with the same page inputs. Its pages are then what was reviewed, and its bound pages are
// built from the versions they were reviewed with, so the publication may proceed. Everything a page is built from
// must be equal: the items with their page input digests and locations, the files, the configuration, the plugin,
// the mappings and the upstream binding. Only the tables, the upstream revision (a commit that changed a table only),
// each item's own revision and what a plugin observed (never read by the build) and the time may differ.
import { canonicalJson } from '../shared/canonical.js';
import { readManifest, type SnapshotId, type SnapshotManifest, type SourceSite } from '../sources/snapshots.js';

/** A manifest without what a table-only sync may change. */
function pageInputs(manifest: SnapshotManifest): unknown {
  const {
    tables: _tables,
    collection_documents: _documents,
    revision: _revision,
    created_at: _created,
    items,
    ...rest
  } = manifest;
  const pages = items.map(({ revision: _itemRevision, observed: _observed, ...item }) => item);
  return { ...rest, items: pages };
}

/** True when the two snapshots of `source` have equal page inputs; false when either cannot be read. */
export async function tableOnlyChange(
  site: Pick<SourceSite, 'stateDir'>,
  source: string,
  reviewed: string,
  now: string,
): Promise<boolean> {
  const read = (snapshot: string) => readManifest(site, source, snapshot as SnapshotId).catch(() => null);
  const [before, after] = await Promise.all([read(reviewed), read(now)]);
  if (before === null || after === null) return false;
  return canonicalJson(pageInputs(before)) === canonicalJson(pageInputs(after));
}
