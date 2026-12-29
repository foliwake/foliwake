// The rows under the list of sources: those taken out of the site for good that something is left of. No list of the
// server tells which removals are not finished, so the plan of each candidate is asked for. No React here.
import type { RemovePlan, RetiredSource } from '../../../api/source-removal-types';
import type { Job, SiteView, SourceView } from '../../../api/types';
import { isRepair } from './removal-run';
import { filesGoText, quoted } from './removal-texts';

export interface Candidate {
  source: string;
  plugin: string;
  /** Asked only for removals that were lost: it is a source of the site like any other. */
  isProbe: boolean;
}

/**
 * `unfinished`: somebody has to go on; `repair`: removals were lost and are written back first; `waiting`: only its
 * files are left, and the server removes them; `unread`: its plan could not be read.
 */
export type RowState = 'unfinished' | 'repair' | 'waiting' | 'unread';

export interface RemovedRow {
  source: string;
  plugin: string;
  state: RowState;
  title: string;
  note: string;
}

const LOST = 'SOURCE_RETIREMENT_LOST';

/** Whether «Remove source…» is offered: a paused source with something upstream. The plan says whether it can be. */
export const isRemovalOffered = ({ enabled, mode, plugin }: Pick<SourceView, 'enabled' | 'mode' | 'plugin'>): boolean =>
  !enabled && mode !== 'working-folder' && plugin !== 'local-markdown';

/** A source without a name of its own is called as its plugin, and so are others: the id tells them apart. */
export const nameWithId = ({ id, displayName }: Pick<SourceView, 'id' | 'displayName'>): string =>
  displayName === id ? id : `${displayName} (${id})`;

/** The sources to list: without those that are out, while the settings that were read still name them. */
export function listedSources(site: Pick<SiteView, 'sources' | 'diagnostics'>, out: ReadonlySet<string>): SourceView[] {
  const retired = (site.diagnostics ?? []).filter((one) => one.code === 'SOURCE_RETIRED').map((one) => one.source);
  return site.sources.filter(({ id }) => !retired.includes(id) && !out.has(id));
}

/** The plan of any source tells the removals that were lost. */
function probeOf(site: Pick<SiteView, 'sources'>, jobs: readonly Job[]): Candidate[] {
  const [first] = site.sources;
  const isLost = jobs.some((job) => job.code === LOST);
  return isLost && first ? [{ source: first.id, plugin: first.plugin, isProbe: true }] : [];
}

/**
 * Which sources to ask about: those taken out, and those with pages that the settings do not name (an entry deleted by
 * hand, or a state folder from before the removal).
 */
export function candidatesOf(
  site: Pick<SiteView, 'sources' | 'identity'>,
  retired: readonly RetiredSource[],
  jobs: readonly Job[],
): Candidate[] {
  const named = new Set([...site.sources.map((one) => one.id), ...retired.map((one) => one.id)]);
  const missing = (site.identity?.boundSources ?? []).filter((one) => !named.has(one.source));
  const found = [
    ...retired.map(({ id, plugin }) => ({ source: id, plugin, isProbe: false })),
    ...missing.map(({ source, plugin }) => ({ source, plugin, isProbe: false })),
  ];
  return found.length > 0 ? found : probeOf(site, jobs);
}

/** About the first one that was lost, whichever source was asked: its removal is what goes on after the repair. */
function repairRow({ source, expect: { repair } }: RemovePlan): RemovedRow {
  const title = 'Removal was lost';
  const note = `the server’s record of removing ${quoted(repair)} is gone`;
  return { source: repair[0] ?? source, plugin: '', state: 'repair', title, note };
}

/** What is left of a source; `plan` null: it could not be read. Null: nothing to say. */
export function rowOf(candidate: Candidate, plan: RemovePlan | null, now: Date = new Date()): RemovedRow | null {
  const { source, plugin, isProbe } = candidate;
  const row = (state: RowState, title: string, note: string) => ({ source, plugin, state, title, note });
  if (plan !== null && isRepair(plan)) return repairRow(plan);
  if (isProbe) return null;
  if (plan === null) return row('unread', 'Not known', 'what is left could not be read');
  if (plan.next === 'done') return null;
  if (plan.next === 'wait') return row('waiting', 'Removed', `files go ${filesGoText(plan.files.removableAfter, now)}`);
  if (plan.retired === undefined) return row('unfinished', 'Not in the settings', 'the site still has its pages');
  return row('unfinished', 'Removal not finished', 'its files stay until it is');
}

/** The rows to show. Every plan tells the same lost removals: they come first, and are said once. */
export function rowsOf(rows: readonly (RemovedRow | null)[]): RemovedRow[] {
  const shown = rows.filter((row) => row !== null);
  const repair = shown.find((row) => row.state === 'repair');
  return repair ? [repair] : shown;
}
