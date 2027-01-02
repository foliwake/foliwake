// What live has in a source when a sync is planned (document-plan.ts): the tables its code reads, and the files of the
// selected snapshot.
import type { JobContext } from '../sources/sync-job.js';
import { readManifest, readSelection } from '../sources/snapshot-records.js';
import type { LiveInputs } from './document-plan.js';
import { documentCollections } from './document-roots.js';
import type { CollectionConfigs, TableRequest } from './requests.js';

const NOTHING: LiveInputs = { tables: [], files: [] };

/** The pages and media of the selected snapshot; none without one that can be read. */
async function selectedFiles({ stateDir, source }: JobContext): Promise<string[]> {
  if (stateDir === null) return [];
  const selection = await readSelection({ stateDir }, source.id).catch(() => null);
  if (selection === null) return [];
  const manifest = await readManifest({ stateDir }, source.id, selection.snapshot).catch(() => null);
  return Object.keys(manifest?.files ?? {});
}

/** Nothing is read while no code names a folder of documents. */
export async function liveInputsOf(
  job: JobContext,
  { live, prepared, waiting, workingDocuments }: CollectionConfigs,
  requests: readonly TableRequest[],
): Promise<LiveInputs> {
  const codes = [live, prepared, waiting, workingDocuments];
  if (codes.every((site) => documentCollections(site ?? null).length === 0)) return NOTHING;
  const tables = requests.filter((request) => request.live !== null || request.redirect !== undefined);
  return { tables: tables.map(({ path }) => path), files: await selectedFiles(job) };
}
