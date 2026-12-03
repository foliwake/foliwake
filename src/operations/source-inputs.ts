// The source snapshots a preview or publication is pinned with, and
// the reviewed ("expected") version a publication must match.
//
// A snapshot-mode source's pages come from its selected snapshot. The
// selection may move at any time (a sync in another tab, process or host),
// so the content root is pinned between two reads of every selection: when
// both reads agree, the content root holds exactly those snapshots (a new
// selection always has a new sequence, so A → B → A cannot hide). The pinned
// selections travel with the operation (`inputs`): a preview records them,
// a publication compares them with the ones recorded for the reviewed preview
// (src/publish/index.ts, PUBLISH_PREVIEW_CHANGED). Working-folder sources
// have no snapshot; their pages are compared by content instead.
import type { SourceInput } from '../publish/db.js';
import { SourceError } from '../sources/config.js';
import { type SourceSite, isWorkingFolder, readManifest, readSelection } from '../sources/snapshots.js';

export type SourceInputs = Record<string, SourceInput>;

/** The selected snapshot of every snapshot-mode source that has one (disabled sources included, as the content root includes them). */
export async function readSourceInputs(site: Pick<SourceSite, 'stateDir' | 'sources'>): Promise<SourceInputs> {
  const out: SourceInputs = {};
  for (const source of site.sources) {
    if (isWorkingFolder(source)) continue;
    const selection = await readSelection(site, source.id);
    if (!selection) continue;
    const manifest = await readManifest(site, source.id, selection.snapshot).catch(() => null);
    out[source.id] = { snapshot: selection.snapshot, sequence: selection.sequence, revision: manifest?.revision ?? null, selected_at: selection.selected_at };
  }
  return out;
}

export function sameInputs(a: SourceInputs, b: SourceInputs): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => b[k] !== undefined && a[k].snapshot === b[k].snapshot && a[k].sequence === b[k].sequence);
}

const PIN_ATTEMPTS = 3;

/**
 * Runs `resolve` (which pins the content root) between two reads of the
 * selections; retried when a sync selected a new snapshot meanwhile.
 * Returns the content root with the selections it holds.
 */
export async function pinWithInputs<T extends { dispose(): Promise<void> }>(site: Pick<SourceSite, 'stateDir' | 'sources'>, resolve: () => Promise<T>): Promise<{ content: T; inputs: SourceInputs }> {
  for (let attempt = 1; attempt <= PIN_ATTEMPTS; attempt += 1) {
    const before = await readSourceInputs(site);
    const content = await resolve();
    let after: SourceInputs;
    try {
      after = await readSourceInputs(site);
    } catch (error) {
      await content.dispose();
      throw error;
    }
    if (sameInputs(before, after)) return { content, inputs: after };
    await content.dispose();
  }
  throw new SourceError('SOURCE_SELECTION_CHANGED', `the selected snapshots kept changing while the content was pinned (${PIN_ATTEMPTS} attempts; syncs are running). Wait for them to finish and run again. Nothing was changed.`);
}

/** One line per pinned source: `docs=ss_… (r2)`. */
export function describeInputs(inputs: SourceInputs | null): string {
  if (!inputs || Object.keys(inputs).length === 0) return 'working folders only';
  return Object.entries(inputs)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([source, input]) => `${source}=${input.snapshot}${input.revision ? ` (${input.revision})` : ''}`)
    .join(', ');
}
